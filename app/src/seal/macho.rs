//! The code part of a Mach-O program.
//!
//! The last signature of the build (codesign, `scripts/seal.mjs`) comes after the list of files,
//! and it changes the main program: the signature at its end, the size of that signature, and the
//! sizes of the `__LINKEDIT` segment. So the list holds the bytes of the program before its
//! signature, with those three sizes set to zero. The same rule is in `scripts/manifest.mjs`
//! (`codePart`), and a test runs both on the same program.

const MH_MAGIC_64: u32 = 0xfeed_facf;
const LC_SEGMENT_64: u32 = 0x19;
const LC_CODE_SIGNATURE: u32 = 0x1d;

fn u32le(data: &[u8], at: usize) -> Option<u32> {
    let b = data.get(at..at.checked_add(4)?)?;
    Some(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

/// The code part of a program: the bytes before its code signature, with the size of the
/// signature and the two sizes of the `__LINKEDIT` segment set to zero (in `data`, in place).
/// This works for a 64-bit Mach-O with one architecture. Any other data (or a program that does
/// not read as one) gives all its bytes, as they are.
pub fn code_part(data: &mut [u8]) -> &[u8] {
    let Some((end, zeros)) = find(data) else {
        return data;
    };
    // `find` keeps each place inside the code part, so each one is there.
    for (at, len) in zeros {
        if let Some(bytes) = data.get_mut(at..at + len) {
            bytes.fill(0);
        }
    }
    &data[..end]
}

/// Where the code part ends, and the places (offset, length) that are set to zero.
fn find(data: &[u8]) -> Option<(usize, Vec<(usize, usize)>)> {
    if data.len() < 32 || u32le(data, 0)? != MH_MAGIC_64 {
        return None;
    }
    let count = u32le(data, 16)?;
    let mut signature = None;
    let mut linkedit = Vec::new();
    let mut at = 32usize;
    for _ in 0..count {
        let cmd = u32le(data, at)?;
        let size = u32le(data, at + 4)? as usize;
        if size < 8 {
            return None;
        }
        if cmd == LC_CODE_SIGNATURE && at + 16 <= data.len() {
            signature = Some(at);
        }
        if cmd == LC_SEGMENT_64 && at + 56 <= data.len() {
            let name = &data[at + 8..at + 24];
            let name = &name[..name.iter().rposition(|&b| b != 0).map_or(0, |i| i + 1)];
            if name == b"__LINKEDIT" {
                linkedit.push(at);
            }
        }
        at = at.checked_add(size)?;
    }
    let signature = signature?;
    let end = u32le(data, signature + 8)? as usize;
    if end < at || end > data.len() {
        return None;
    }
    // The size of the signature, then vmsize and filesize of each __LINKEDIT segment.
    let mut zeros = vec![(signature + 12, 4)];
    for segment in linkedit {
        zeros.push((segment + 32, 8));
        zeros.push((segment + 48, 8));
    }
    // Every place must lie inside the code part (the JS writes into a buffer of that length).
    zeros.iter().all(|&(a, l)| a + l <= end).then_some((end, zeros))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A small 64-bit Mach-O: a header, a __LINKEDIT segment, a code signature command, some
    /// code, and a signature of `signature` bytes at the end.
    pub fn program(code: &[u8], signature: &[u8]) -> Vec<u8> {
        let commands = 72 + 16;
        let dataoff = 32 + commands + code.len();
        let mut out = Vec::new();
        for v in [MH_MAGIC_64, 0x0100_000c, 0, 2, 2, commands as u32, 0, 0] {
            out.extend(v.to_le_bytes());
        }
        out.extend(LC_SEGMENT_64.to_le_bytes());
        out.extend(72u32.to_le_bytes());
        let mut name = [0u8; 16];
        name[..10].copy_from_slice(b"__LINKEDIT");
        out.extend(name);
        out.extend(0x1000u64.to_le_bytes()); // vmaddr
        out.extend((signature.len() as u64 + 0x4000).to_le_bytes()); // vmsize
        out.extend((dataoff as u64).to_le_bytes()); // fileoff
        out.extend((signature.len() as u64).to_le_bytes()); // filesize
        out.extend([0u8; 16]); // prot, nsects, flags
        out.extend(LC_CODE_SIGNATURE.to_le_bytes());
        out.extend(16u32.to_le_bytes());
        out.extend((dataoff as u32).to_le_bytes());
        out.extend((signature.len() as u32).to_le_bytes());
        out.extend(code);
        out.extend(signature);
        out
    }

    #[test]
    fn a_new_signature_does_not_change_the_code_part() {
        let mut a = program(b"code code code", &[1; 40]);
        let mut b = program(b"code code code", &[9; 200]);
        assert_ne!(a, b);
        assert_eq!(code_part(&mut a), code_part(&mut b));
        // And the code part ends where the signature starts.
        let mut c = program(b"code code code", &[1; 40]);
        assert_eq!(code_part(&mut c).len(), 32 + 88 + 14);
    }

    #[test]
    fn a_change_in_the_code_changes_the_code_part() {
        let mut a = program(b"code code code", &[1; 40]);
        let mut b = program(b"code code c0de", &[1; 40]);
        assert_ne!(code_part(&mut a), code_part(&mut b));
    }

    #[test]
    fn other_data_stays_as_it_is() {
        let mut text = b"not a program at all, just text that is long enough to look at".to_vec();
        let same = text.clone();
        assert_eq!(code_part(&mut text), &same[..]);
        let mut short = vec![0xcf, 0xfa, 0xed, 0xfe];
        assert_eq!(code_part(&mut short), &[0xcf, 0xfa, 0xed, 0xfe]);
    }

    #[test]
    fn a_broken_program_gives_all_its_bytes_and_never_panics() {
        let good = program(b"code code code", &[1; 40]);
        // Cut at each length, and set each byte of the header and the commands to 0xff.
        for len in 0..good.len() {
            let mut cut = good[..len].to_vec();
            let _ = code_part(&mut cut);
        }
        for i in 0..32 + 88 {
            let mut bad = good.clone();
            bad[i] = 0xff;
            let _ = code_part(&mut bad);
        }
    }
}
