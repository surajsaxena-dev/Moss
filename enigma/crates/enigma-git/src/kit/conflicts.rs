//! The conflict helper: find the conflict blocks in a file and write the file
//! again with your choice for each block. The functions are pure, so the tests
//! check them with no repo.
//!
//! A block in a file:
//!
//! ```text
//! <<<<<<< HEAD (your version)
//! ...
//! ||||||| base (the old version, with diff3; it can be missing)
//! ...
//! =======
//! ...
//! >>>>>>> other (their version)
//! ```

use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConflictBlock {
    /// The line of "<<<<<<<", 1-based.
    pub line: usize,
    pub ours_label: String,
    pub theirs_label: String,
    pub ours: String,
    pub base: Option<String>,
    pub theirs: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
pub enum Choice {
    #[serde(rename = "ours")]
    Ours,
    #[serde(rename = "theirs")]
    Theirs,
    #[serde(rename = "both")]
    Both,
    #[serde(rename = "both-theirs-first")]
    BothTheirsFirst,
}

enum Part {
    Text(Vec<String>),
    Block { block: ConflictBlock, ours: Vec<String>, theirs: Vec<String> },
}

/// The label after a marker of 7 characters: "<<<<<<<" alone, or "<<<<<<< label".
fn marker(line: &str, c: char) -> Option<&str> {
    let rest = line.strip_prefix(&c.to_string().repeat(7))?;
    if rest.is_empty() {
        return Some("");
    }
    rest.strip_prefix(' ')
}

fn split(text: &str) -> Vec<Part> {
    let lines: Vec<&str> = text.split('\n').collect();
    let mut parts = Vec::new();
    let mut plain: Vec<String> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let Some(start) = marker(lines[i], '<') else {
            plain.push(lines[i].to_owned());
            i += 1;
            continue;
        };
        // Find the whole block; a broken block stays as text.
        let (mut ours, mut base, mut theirs) = (Vec::new(), Vec::new(), Vec::new());
        #[derive(PartialEq)]
        enum State {
            Ours,
            Base,
            Theirs,
        }
        let mut state = State::Ours;
        let mut has_base = false;
        let mut end: Option<&str> = None;
        let mut j = i + 1;
        while j < lines.len() {
            let l = lines[j];
            if state == State::Ours && marker(l, '|').is_some() {
                state = State::Base;
                has_base = true;
                j += 1;
                continue;
            }
            if state != State::Theirs && l == "=======" {
                state = State::Theirs;
                j += 1;
                continue;
            }
            if state == State::Theirs
                && let Some(label) = marker(l, '>')
            {
                end = Some(label);
                break;
            }
            match state {
                State::Ours => ours.push(l.to_owned()),
                State::Base => base.push(l.to_owned()),
                State::Theirs => theirs.push(l.to_owned()),
            }
            j += 1;
        }
        let Some(end) = end else {
            plain.push(lines[i].to_owned());
            i += 1;
            continue;
        };
        if !plain.is_empty() {
            parts.push(Part::Text(std::mem::take(&mut plain)));
        }
        parts.push(Part::Block {
            block: ConflictBlock {
                line: i + 1,
                ours_label: start.to_owned(),
                theirs_label: end.to_owned(),
                ours: ours.join("\n"),
                base: has_base.then(|| base.join("\n")),
                theirs: theirs.join("\n"),
            },
            ours,
            theirs,
        });
        i = j + 1;
    }
    if !plain.is_empty() {
        parts.push(Part::Text(plain));
    }
    parts
}

/// The conflict blocks of a file.
pub fn conflict_blocks(text: &str) -> Vec<ConflictBlock> {
    split(text)
        .into_iter()
        .filter_map(|p| match p {
            Part::Block { block, .. } => Some(block),
            Part::Text(_) => None,
        })
        .collect()
}

/// The text of a file with a choice for each block.
pub fn resolve_text(text: &str, choices: &[Choice]) -> Result<String, String> {
    let parts = split(text);
    let blocks = parts.iter().filter(|p| matches!(p, Part::Block { .. })).count();
    if choices.len() != blocks {
        return Err(format!("The file has {blocks} conflict blocks, and {} choices came.", choices.len()));
    }
    let mut n = 0;
    let mut out: Vec<String> = Vec::new();
    for p in parts {
        match p {
            Part::Text(lines) => out.extend(lines),
            Part::Block { ours, theirs, .. } => {
                let c = choices[n];
                n += 1;
                match c {
                    Choice::Ours => out.extend(ours),
                    Choice::Theirs => out.extend(theirs),
                    Choice::Both => {
                        out.extend(ours);
                        out.extend(theirs);
                    }
                    Choice::BothTheirsFirst => {
                        out.extend(theirs);
                        out.extend(ours);
                    }
                }
            }
        }
    }
    Ok(out.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const FILE: &str = "top\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> feature\nmiddle\n<<<<<<< HEAD\na\n||||||| base\nb\n=======\nc\n>>>>>>> feature\nend\n";

    #[test]
    fn finds_blocks() {
        let blocks = conflict_blocks(FILE);
        assert_eq!(blocks.len(), 2);
        assert_eq!((blocks[0].line, blocks[0].ours.as_str(), blocks[0].theirs.as_str(), blocks[0].base.clone()), (2, "mine", "theirs", None));
        assert_eq!((blocks[0].ours_label.as_str(), blocks[0].theirs_label.as_str()), ("HEAD", "feature"));
        assert_eq!(blocks[1].base.as_deref(), Some("b"));
        assert_eq!(blocks[1].line, 8);
    }

    #[test]
    fn resolves_with_a_choice_for_each_block() {
        assert_eq!(resolve_text(FILE, &[Choice::Ours, Choice::Theirs]).unwrap(), "top\nmine\nmiddle\nc\nend\n");
        assert_eq!(resolve_text(FILE, &[Choice::Both, Choice::BothTheirsFirst]).unwrap(), "top\nmine\ntheirs\nmiddle\nc\na\nend\n");
        assert!(resolve_text(FILE, &[Choice::Ours]).is_err());
    }

    #[test]
    fn a_broken_block_stays_text() {
        let text = "<<<<<<< HEAD\nno end\n";
        assert!(conflict_blocks(text).is_empty());
        assert_eq!(resolve_text(text, &[]).unwrap(), text);
        // A marker with other text after it is not a marker.
        assert!(conflict_blocks("<<<<<<<x\na\n=======\nb\n>>>>>>> y\n").is_empty());
    }
}
