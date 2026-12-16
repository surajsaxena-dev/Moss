//! A client of the Java Debug Wire Protocol (JDWP) over TCP.
//!
//! - It connects only to 127.0.0.1. The connection starts with the JDWP handshake: the same 14
//!   bytes go each way.
//! - Packets are big-endian, with a header of 11 bytes. The first request is
//!   VirtualMachine.IDSizes: the sizes of the ids come from the VM.
//! - Each request has a time limit (10 s). A late reply is dropped.
//! - A packet larger than 64 MB is not kept: the client skips its bytes, and the request that
//!   waits for it fails.
//! - The VM sends only events (Event.Composite). The client answers none of them, because the VM
//!   expects no answer.

use enigma_core::EngineError;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::net::tcp::OwnedWriteHalf;
use tokio::sync::oneshot;

pub const MAX_PACKET: usize = 64 * 1024 * 1024;
pub const REQUEST_MS: u64 = 10_000;
const HEADER: usize = 11;
const REPLY: u8 = 0x80;
const HANDSHAKE: &[u8] = b"JDWP-Handshake";
const MAX_HELD: usize = 10_000;

/// JDWP error codes that Moss acts on. The negative codes are errors of the client itself.
pub mod code {
    pub const TIMEOUT: i32 = -1;
    pub const CLOSED: i32 = -2;
    pub const TOO_LARGE: i32 = -3;
    pub const BAD_PACKET: i32 = -4;
    pub const INVALID_THREAD: i32 = 10;
    pub const THREAD_NOT_SUSPENDED: i32 = 13;
    pub const THREAD_NOT_ALIVE: i32 = 15;
    pub const INVALID_OBJECT: i32 = 20;
    pub const INVALID_FRAMEID: i32 = 30;
    pub const NO_MORE_FRAMES: i32 = 31;
    pub const OPAQUE_FRAME: i32 = 32;
    pub const INVALID_SLOT: i32 = 35;
    pub const ABSENT_INFORMATION: i32 = 101;
    pub const VM_DEAD: i32 = 112;
    pub const INVALID_INDEX: i32 = 503;
    pub const NATIVE_METHOD: i32 = 511;
}

fn message_of(c: i32) -> String {
    match c {
        code::TIMEOUT => "The Java program did not answer in time.".into(),
        code::CLOSED => "The connection to the Java program is closed.".into(),
        code::TOO_LARGE => "The answer of the Java program is larger than 64 MB.".into(),
        code::BAD_PACKET => "The Java program sent a bad packet.".into(),
        code::INVALID_THREAD => "The thread is gone.".into(),
        code::THREAD_NOT_SUSPENDED => "The thread runs. Pause the program first.".into(),
        code::THREAD_NOT_ALIVE => "The thread has ended.".into(),
        code::INVALID_OBJECT => "The object is gone.".into(),
        code::INVALID_FRAMEID => "The frame is gone: the program went on.".into(),
        code::NO_MORE_FRAMES => "The thread has no more frames.".into(),
        code::OPAQUE_FRAME => "Moss cannot read this frame (native code).".into(),
        code::INVALID_SLOT => "The variable is not available here.".into(),
        code::ABSENT_INFORMATION => "The class has no debug information for this.".into(),
        code::VM_DEAD => "The program has ended.".into(),
        code::INVALID_INDEX => "The index is out of bounds.".into(),
        code::NATIVE_METHOD => "The method is native code.".into(),
        other => format!("The Java program sent the JDWP error {other}."),
    }
}

/// An error of the VM (a JDWP error code) or of the connection.
#[derive(Debug, Clone)]
pub struct JdwpError {
    pub code: i32,
    pub message: String,
}

impl JdwpError {
    pub fn new(code: i32) -> Self {
        Self { code, message: message_of(code) }
    }

    pub fn with(code: i32, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }

    pub fn is(&self, c: i32) -> bool {
        self.code == c
    }
}

impl From<JdwpError> for EngineError {
    fn from(e: JdwpError) -> Self {
        let kind = match e.code {
            code::TIMEOUT => "E_TIMEOUT",
            code::TOO_LARGE => "E_LIMIT",
            code::CLOSED | code::VM_DEAD => "E_UNAVAILABLE",
            code::THREAD_NOT_SUSPENDED => "E_CONFLICT",
            code::INVALID_THREAD | code::THREAD_NOT_ALIVE | code::INVALID_OBJECT | code::INVALID_FRAMEID | code::NO_MORE_FRAMES => "E_NOT_FOUND",
            _ => "E_INVALID",
        };
        EngineError::new(kind, e.message)
    }
}

pub type JResult<T> = std::result::Result<T, JdwpError>;

pub mod event {
    pub const SINGLE_STEP: u8 = 1;
    pub const BREAKPOINT: u8 = 2;
    pub const EXCEPTION: u8 = 4;
    pub const THREAD_START: u8 = 6;
    pub const THREAD_DEATH: u8 = 7;
    pub const CLASS_PREPARE: u8 = 8;
    pub const VM_START: u8 = 90;
    pub const VM_DEATH: u8 = 99;
}

pub mod suspend {
    pub const NONE: u8 = 0;
    pub const EVENT_THREAD: u8 = 1;
    pub const ALL: u8 = 2;
}

pub mod step_depth {
    pub const INTO: i32 = 0;
    pub const OVER: i32 = 1;
    pub const OUT: i32 = 2;
}

pub const STEP_SIZE_LINE: i32 = 1;

pub mod thread_status {
    pub const ZOMBIE: i32 = 0;
    pub const SLEEPING: i32 = 2;
    pub const MONITOR: i32 = 3;
    pub const WAIT: i32 = 4;
}

pub mod class_status {
    pub const PREPARED: i32 = 2;
}

/// The access flags of the class file format.
pub mod acc {
    pub const STATIC: i32 = 0x0008;
    pub const NATIVE: i32 = 0x0100;
    pub const ABSTRACT: i32 = 0x0400;
}

#[derive(Debug, Clone, Copy)]
pub struct IdSizes {
    pub field: usize,
    pub method: usize,
    pub object: usize,
    pub reference_type: usize,
    pub frame: usize,
}

pub const DEFAULT_ID_SIZES: IdSizes = IdSizes { field: 8, method: 8, object: 8, reference_type: 8, frame: 8 };

#[derive(Debug, Clone, Copy)]
pub enum IdKind {
    Object,
    RefType,
    Method,
    Field,
    Frame,
}

fn size_of(s: &IdSizes, k: IdKind) -> usize {
    match k {
        IdKind::Object => s.object,
        IdKind::RefType => s.reference_type,
        IdKind::Method => s.method,
        IdKind::Field => s.field,
        IdKind::Frame => s.frame,
    }
}

/// A tagged value. The tags of objects: 'L' object, 's' string, 't' thread, 'g' thread group,
/// 'l' class loader, 'c' class object, '[' array. An object id of 0 is null.
#[derive(Debug, Clone, PartialEq)]
pub enum JValue {
    Byte(i8),
    Char(u16),
    Double(f64),
    Float(f32),
    Int(i32),
    Short(i16),
    Long(i64),
    Bool(bool),
    Void,
    Object { tag: u8, id: u64 },
}

pub fn is_object_tag(tag: u8) -> bool {
    matches!(tag, b'L' | b's' | b't' | b'g' | b'l' | b'c' | b'[')
}

impl JValue {
    pub fn null() -> Self {
        JValue::Object { tag: b'L', id: 0 }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Location {
    pub type_tag: u8,
    pub class_id: u64,
    pub method_id: u64,
    /// The code index. -1 in a native method.
    pub index: i64,
}

/// Decode the "modified UTF-8" of the JVM: NUL takes two bytes, and a character above U+FFFF is
/// two surrogates of three bytes each.
pub fn decode_modified_utf8(bytes: &[u8]) -> String {
    // Standard UTF-8 has no 0xC0 byte, and 0xED starts the surrogates: without them the text is plain UTF-8.
    if !bytes.contains(&0xc0) && !bytes.contains(&0xed) {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    let at = |i: usize| u16::from(bytes.get(i).copied().unwrap_or(0) & 0x3f);
    let mut units: Vec<u16> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b < 0x80 {
            units.push(u16::from(b));
            i += 1;
        } else if b & 0xe0 == 0xc0 && i + 1 < bytes.len() {
            units.push((u16::from(b & 0x1f) << 6) | at(i + 1));
            i += 2;
        } else if b & 0xf0 == 0xe0 && i + 2 < bytes.len() {
            units.push((u16::from(b & 0x0f) << 12) | (at(i + 1) << 6) | at(i + 2));
            i += 3;
        } else if b & 0xf8 == 0xf0 && i + 3 < bytes.len() {
            let cp = (u32::from(b & 0x07) << 18) | (u32::from(at(i + 1)) << 12) | (u32::from(at(i + 2)) << 6) | u32::from(at(i + 3));
            let v = cp.wrapping_sub(0x10000);
            units.push((0xd800 + (v >> 10)) as u16);
            units.push((0xdc00 + (v & 0x3ff)) as u16);
            i += 4;
        } else {
            units.push(0xfffd);
            i += 1;
        }
    }
    String::from_utf16_lossy(&units)
}

/// Reads the data of a packet. A read past the end is an error.
pub struct DataReader {
    data: Vec<u8>,
    pos: usize,
    sizes: IdSizes,
}

impl DataReader {
    pub fn new(data: Vec<u8>, sizes: IdSizes) -> Self {
        Self { data, pos: 0, sizes }
    }

    fn need(&mut self, n: usize) -> JResult<usize> {
        if self.pos + n > self.data.len() {
            return Err(JdwpError::with(code::BAD_PACKET, "The Java program sent a packet that is too short."));
        }
        let at = self.pos;
        self.pos += n;
        Ok(at)
    }

    pub fn u8(&mut self) -> JResult<u8> {
        let at = self.need(1)?;
        Ok(self.data[at])
    }

    pub fn bool(&mut self) -> JResult<bool> {
        Ok(self.u8()? != 0)
    }

    pub fn u16(&mut self) -> JResult<u16> {
        let at = self.need(2)?;
        Ok(u16::from_be_bytes([self.data[at], self.data[at + 1]]))
    }

    pub fn i32(&mut self) -> JResult<i32> {
        let at = self.need(4)?;
        Ok(i32::from_be_bytes([self.data[at], self.data[at + 1], self.data[at + 2], self.data[at + 3]]))
    }

    pub fn i64(&mut self) -> JResult<i64> {
        let at = self.need(8)?;
        let mut b = [0u8; 8];
        b.copy_from_slice(&self.data[at..at + 8]);
        Ok(i64::from_be_bytes(b))
    }

    pub fn id(&mut self, kind: IdKind) -> JResult<u64> {
        let size = size_of(&self.sizes, kind);
        let at = self.need(size)?;
        let mut v = 0u64;
        for i in 0..size {
            v = (v << 8) | u64::from(self.data[at + i]);
        }
        Ok(v)
    }

    pub fn string(&mut self) -> JResult<String> {
        let length = self.i32()?;
        if length < 0 {
            return Err(JdwpError::new(code::BAD_PACKET));
        }
        let at = self.need(length as usize)?;
        Ok(decode_modified_utf8(&self.data[at..at + length as usize]))
    }

    pub fn location(&mut self) -> JResult<Location> {
        Ok(Location { type_tag: self.u8()?, class_id: self.id(IdKind::RefType)?, method_id: self.id(IdKind::Method)?, index: self.i64()? })
    }

    /// A value with its tag first.
    pub fn value(&mut self) -> JResult<JValue> {
        let tag = self.u8()?;
        self.untagged(tag)
    }

    /// A value whose tag the reader knows already.
    pub fn untagged(&mut self, tag: u8) -> JResult<JValue> {
        Ok(match tag {
            b'B' => JValue::Byte(self.u8()? as i8),
            b'C' => JValue::Char(self.u16()?),
            b'S' => JValue::Short(self.u16()? as i16),
            b'I' => JValue::Int(self.i32()?),
            b'F' => JValue::Float(f32::from_bits(self.i32()? as u32)),
            b'D' => JValue::Double(f64::from_bits(self.i64()? as u64)),
            b'J' => JValue::Long(self.i64()?),
            b'Z' => JValue::Bool(self.bool()?),
            b'V' => JValue::Void,
            t if is_object_tag(t) => JValue::Object { tag: t, id: self.id(IdKind::Object)? },
            _ => return Err(JdwpError::with(code::BAD_PACKET, "The Java program sent a value with an unknown tag.")),
        })
    }

    /// An array region: a tag, a count, then the values (untagged for primitives).
    pub fn array_region(&mut self) -> JResult<Vec<JValue>> {
        let tag = self.u8()?;
        let count = self.i32()?.max(0);
        let primitive = b"BCDFIJSZ".contains(&tag);
        let mut out = Vec::new();
        for _ in 0..count {
            out.push(if primitive { self.untagged(tag)? } else { self.value()? });
        }
        Ok(out)
    }
}

/// Builds the data of a command.
pub struct DataWriter {
    buf: Vec<u8>,
    sizes: IdSizes,
}

impl DataWriter {
    pub fn new(sizes: IdSizes) -> Self {
        Self { buf: Vec::new(), sizes }
    }

    pub fn u8(&mut self, v: u8) -> &mut Self {
        self.buf.push(v);
        self
    }

    pub fn bool(&mut self, v: bool) -> &mut Self {
        self.u8(u8::from(v))
    }

    pub fn i32(&mut self, v: i32) -> &mut Self {
        self.buf.extend_from_slice(&v.to_be_bytes());
        self
    }

    pub fn i64(&mut self, v: i64) -> &mut Self {
        self.buf.extend_from_slice(&v.to_be_bytes());
        self
    }

    pub fn id(&mut self, kind: IdKind, v: u64) -> &mut Self {
        let size = size_of(&self.sizes, kind);
        for i in (0..size).rev() {
            self.buf.push(((v >> (8 * i)) & 0xff) as u8);
        }
        self
    }

    pub fn string(&mut self, s: &str) -> &mut Self {
        self.i32(s.len() as i32);
        self.buf.extend_from_slice(s.as_bytes());
        self
    }

    pub fn location(&mut self, l: &Location) -> &mut Self {
        self.u8(l.type_tag).id(IdKind::RefType, l.class_id).id(IdKind::Method, l.method_id).i64(l.index)
    }

    pub fn into_bytes(self) -> Vec<u8> {
        self.buf
    }
}

/// A command packet, as the debugger sends it.
pub fn encode_packet(id: u32, command_set: u8, command: u8, data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER + data.len());
    out.extend_from_slice(&((HEADER + data.len()) as u32).to_be_bytes());
    out.extend_from_slice(&id.to_be_bytes());
    out.push(0);
    out.push(command_set);
    out.push(command);
    out.extend_from_slice(data);
    out
}

/// A reply packet, as the VM sends it (for tests and fakes).
#[cfg(test)]
pub fn encode_reply(id: u32, error_code: u16, data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER + data.len());
    out.extend_from_slice(&((HEADER + data.len()) as u32).to_be_bytes());
    out.extend_from_slice(&id.to_be_bytes());
    out.push(REPLY);
    out.extend_from_slice(&error_code.to_be_bytes());
    out.extend_from_slice(data);
    out
}

#[derive(Debug)]
pub struct Packet {
    pub id: u32,
    pub flags: u8,
    pub command_set: u8,
    pub command: u8,
    pub error_code: u16,
    pub data: Vec<u8>,
    /// True for a packet larger than the limit. Its data is empty.
    pub too_large: bool,
}

/// Cuts a byte stream into packets. Chunks can split a packet or hold several.
pub struct PacketReader {
    buffer: Vec<u8>,
    /// The bytes of a packet that is too large and that are still to come.
    skip: usize,
    max: usize,
}

impl Default for PacketReader {
    fn default() -> Self {
        Self::new(MAX_PACKET)
    }
}

impl PacketReader {
    pub fn new(max: usize) -> Self {
        Self { buffer: Vec::new(), skip: 0, max }
    }

    /// Add bytes. It gives the packets that are complete now. A bad length is an error.
    pub fn push(&mut self, chunk: &[u8]) -> JResult<Vec<Packet>> {
        let mut bytes = chunk;
        if self.skip > 0 {
            let n = self.skip.min(bytes.len());
            self.skip -= n;
            bytes = &bytes[n..];
        }
        self.buffer.extend_from_slice(bytes);
        let mut out = Vec::new();
        while self.buffer.len() >= HEADER {
            let length = u32::from_be_bytes([self.buffer[0], self.buffer[1], self.buffer[2], self.buffer[3]]) as usize;
            if length < HEADER {
                return Err(JdwpError::new(code::BAD_PACKET));
            }
            if length > self.max {
                out.push(Packet {
                    id: u32::from_be_bytes([self.buffer[4], self.buffer[5], self.buffer[6], self.buffer[7]]),
                    flags: self.buffer[8],
                    command_set: 0,
                    command: 0,
                    error_code: 0,
                    data: Vec::new(),
                    too_large: true,
                });
                if self.buffer.len() >= length {
                    self.buffer.drain(..length);
                } else {
                    self.skip = length - self.buffer.len();
                    self.buffer.clear();
                }
                continue;
            }
            if self.buffer.len() < length {
                break;
            }
            let raw: Vec<u8> = self.buffer.drain(..length).collect();
            let flags = raw[8];
            let reply = flags & REPLY != 0;
            out.push(Packet {
                id: u32::from_be_bytes([raw[4], raw[5], raw[6], raw[7]]),
                flags,
                command_set: if reply { 0 } else { raw[9] },
                command: if reply { 0 } else { raw[10] },
                error_code: if reply { u16::from_be_bytes([raw[9], raw[10]]) } else { 0 },
                data: raw[HEADER..].to_vec(),
                too_large: false,
            });
        }
        Ok(out)
    }
}

/// The events of the VM, with all the fields that the protocol gives (Moss reads some of them).
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub enum JdwpEvent {
    VmStart { request_id: i32, thread: u64 },
    VmDeath { request_id: i32 },
    ThreadStart { request_id: i32, thread: u64 },
    ThreadDeath { request_id: i32, thread: u64 },
    ClassPrepare { request_id: i32, thread: u64, ref_type_tag: u8, type_id: u64, signature: String, status: i32 },
    Breakpoint { request_id: i32, thread: u64, location: Location },
    SingleStep { request_id: i32, thread: u64, location: Location },
    Exception { request_id: i32, thread: u64, location: Location, exception: u64, catch_location: Option<Location> },
    Unknown { request_id: i32, event_kind: u8 },
}

#[derive(Debug, Clone)]
pub struct EventSet {
    /// The threads that the events suspended: NONE, EVENT_THREAD or ALL.
    pub suspend_policy: u8,
    pub events: Vec<JdwpEvent>,
}

/// Read the data of an Event.Composite command. An event of an unknown kind ends the list,
/// because its length is unknown. A short packet gives the events read so far.
pub fn read_event_set(data: Vec<u8>, sizes: IdSizes) -> Option<EventSet> {
    let mut r = DataReader::new(data, sizes);
    let mut set = EventSet { suspend_policy: r.u8().ok()?, events: Vec::new() };
    let read = |r: &mut DataReader, set: &mut EventSet| -> JResult<()> {
        let count = r.i32()?;
        for _ in 0..count {
            let kind = r.u8()?;
            let request_id = r.i32()?;
            match kind {
                event::VM_START => set.events.push(JdwpEvent::VmStart { request_id, thread: r.id(IdKind::Object)? }),
                event::VM_DEATH => set.events.push(JdwpEvent::VmDeath { request_id }),
                event::THREAD_START => set.events.push(JdwpEvent::ThreadStart { request_id, thread: r.id(IdKind::Object)? }),
                event::THREAD_DEATH => set.events.push(JdwpEvent::ThreadDeath { request_id, thread: r.id(IdKind::Object)? }),
                event::CLASS_PREPARE => set.events.push(JdwpEvent::ClassPrepare {
                    request_id,
                    thread: r.id(IdKind::Object)?,
                    ref_type_tag: r.u8()?,
                    type_id: r.id(IdKind::RefType)?,
                    signature: r.string()?,
                    status: r.i32()?,
                }),
                event::BREAKPOINT => set.events.push(JdwpEvent::Breakpoint { request_id, thread: r.id(IdKind::Object)?, location: r.location()? }),
                event::SINGLE_STEP => set.events.push(JdwpEvent::SingleStep { request_id, thread: r.id(IdKind::Object)?, location: r.location()? }),
                event::EXCEPTION => {
                    let thread = r.id(IdKind::Object)?;
                    let location = r.location()?;
                    r.u8()?; // The tag of the exception object.
                    let exception = r.id(IdKind::Object)?;
                    let catch = r.location()?;
                    set.events.push(JdwpEvent::Exception { request_id, thread, location, exception, catch_location: (catch.class_id != 0).then_some(catch) });
                }
                other => {
                    set.events.push(JdwpEvent::Unknown { request_id, event_kind: other });
                    return Ok(());
                }
            }
        }
        Ok(())
    };
    // A short packet: the events read so far.
    let _ = read(&mut r, &mut set);
    Some(set)
}

#[derive(Debug, Clone)]
pub enum Modifier {
    Count(i32),
    ClassMatch(String),
    ClassExclude(String),
    LocationOnly(Location),
    ExceptionOnly { ref_type: u64, caught: bool, uncaught: bool },
    Step { thread: u64, size: i32, depth: i32 },
}

fn write_modifier(w: &mut DataWriter, m: &Modifier) {
    match m {
        Modifier::Count(n) => {
            w.u8(1).i32(*n);
        }
        Modifier::ClassMatch(p) => {
            w.u8(5).string(p);
        }
        Modifier::ClassExclude(p) => {
            w.u8(6).string(p);
        }
        Modifier::LocationOnly(l) => {
            w.u8(7).location(l);
        }
        Modifier::ExceptionOnly { ref_type, caught, uncaught } => {
            w.u8(8).id(IdKind::RefType, *ref_type).bool(*caught).bool(*uncaught);
        }
        Modifier::Step { thread, size, depth } => {
            w.u8(10).id(IdKind::Object, *thread).i32(*size).i32(*depth);
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Capabilities {
    pub can_get_current_contended_monitor: bool,
    pub can_get_monitor_info: bool,
}

#[derive(Debug, Clone)]
pub struct ClassRef {
    pub ref_type_tag: u8,
    pub id: u64,
    pub status: i32,
}

#[derive(Debug, Clone)]
pub struct MemberInfo {
    pub id: u64,
    pub name: String,
    pub signature: String,
    pub mod_bits: i32,
}

#[derive(Debug, Clone, Copy)]
pub struct LineEntry {
    /// The code index.
    pub index: i64,
    pub line: i32,
}

#[derive(Debug, Clone)]
pub struct VariableInfo {
    /// The first code index where the variable is visible.
    pub index: i64,
    pub name: String,
    pub signature: String,
    /// The number of code indexes where it is visible.
    pub length: i32,
    pub slot: i32,
}

#[derive(Debug, Clone)]
pub struct FrameInfo {
    pub id: u64,
    pub location: Location,
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct MonitorInfo {
    /// The thread that owns the monitor, or 0.
    pub owner: u64,
    pub entry_count: i32,
    pub waiters: Vec<u64>,
}

#[derive(Debug, Clone, Copy)]
pub struct ThreadStatusInfo {
    pub status: i32,
    /// True when the debugger suspended the thread.
    pub suspended: bool,
}

type Pending = oneshot::Sender<JResult<Vec<u8>>>;
type Listener = Arc<dyn Fn(EventSet) + Send + Sync>;

pub struct JdwpClient {
    writer: tokio::sync::Mutex<OwnedWriteHalf>,
    next_id: AtomicU32,
    pending: Mutex<HashMap<u32, Pending>>,
    closed: AtomicBool,
    ready: AtomicBool,
    held: Mutex<Vec<Vec<u8>>>,
    listener: Mutex<Option<Listener>>,
    sizes: OnceLock<IdSizes>,
    on_close: Box<dyn Fn(String) + Send + Sync>,
}

impl JdwpClient {
    /// Connect to a JDWP agent on 127.0.0.1, do the handshake and read the id sizes.
    pub async fn connect(port: u16, limit: Duration, on_close: impl Fn(String) + Send + Sync + 'static) -> JResult<Arc<Self>> {
        if port == 0 {
            return Err(JdwpError::with(code::CLOSED, "The JDWP port is not valid."));
        }
        let begun = std::time::Instant::now();
        let left = || limit.saturating_sub(begun.elapsed());
        let stream = match tokio::time::timeout(left(), TcpStream::connect(("127.0.0.1", port))).await {
            Err(_) => return Err(JdwpError::with(code::TIMEOUT, "The Java program did not answer the JDWP handshake in time.")),
            Ok(Err(e)) => return Err(JdwpError::with(code::CLOSED, format!("Moss could not connect to the Java program: {e}"))),
            Ok(Ok(s)) => s,
        };
        stream.set_nodelay(true).ok();
        let (mut rd, mut wr) = stream.into_split();
        wr.write_all(HANDSHAKE).await.map_err(|e| JdwpError::with(code::CLOSED, format!("Moss could not connect to the Java program: {e}")))?;
        // The handshake: the same 14 bytes come back.
        let mut got: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 4096];
        while got.len() < HANDSHAKE.len() {
            let n = match tokio::time::timeout(left(), rd.read(&mut chunk)).await {
                Err(_) => return Err(JdwpError::with(code::TIMEOUT, "The Java program did not answer the JDWP handshake in time.")),
                Ok(Err(e)) => return Err(JdwpError::with(code::CLOSED, format!("Moss could not connect to the Java program: {e}"))),
                Ok(Ok(0)) => return Err(JdwpError::with(code::CLOSED, "The Java program closed the connection.")),
                Ok(Ok(n)) => n,
            };
            got.extend_from_slice(&chunk[..n]);
        }
        if &got[..HANDSHAKE.len()] != HANDSHAKE {
            return Err(JdwpError::with(code::BAD_PACKET, "The other side did not answer as a JDWP agent."));
        }
        let rest = got[HANDSHAKE.len()..].to_vec();
        let client = Arc::new(Self {
            writer: tokio::sync::Mutex::new(wr),
            next_id: AtomicU32::new(1),
            pending: Mutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
            ready: AtomicBool::new(false),
            held: Mutex::new(Vec::new()),
            listener: Mutex::new(None),
            sizes: OnceLock::new(),
            on_close: Box::new(on_close),
        });
        let c = client.clone();
        tokio::spawn(async move {
            let mut packets = PacketReader::default();
            let mut buf = vec![0u8; 64 * 1024];
            let mut first = Some(rest);
            loop {
                let data: Vec<u8> = match first.take() {
                    Some(r) if !r.is_empty() => r,
                    _ => match rd.read(&mut buf).await {
                        Ok(0) | Err(_) => {
                            c.close("The connection to the Java program closed.");
                            return;
                        }
                        Ok(n) => buf[..n].to_vec(),
                    },
                };
                match packets.push(&data) {
                    Err(_) => {
                        c.close("The Java program sent a bad packet.");
                        return;
                    }
                    Ok(list) => {
                        for p in list {
                            c.dispatch(p);
                        }
                    }
                }
            }
        });
        let sizes_reply = client.request(1, 7, |_| {}, left().as_millis().max(1) as u64).await;
        let setup = (|| -> JResult<IdSizes> {
            let mut r = sizes_reply?;
            let sizes = IdSizes {
                field: r.i32()? as usize,
                method: r.i32()? as usize,
                object: r.i32()? as usize,
                reference_type: r.i32()? as usize,
                frame: r.i32()? as usize,
            };
            if [sizes.field, sizes.method, sizes.object, sizes.reference_type, sizes.frame].iter().any(|n| *n < 1 || *n > 8) {
                return Err(JdwpError::with(code::BAD_PACKET, "The Java program sent id sizes that Moss cannot read."));
            }
            Ok(sizes)
        })();
        match setup {
            Ok(sizes) => {
                let _ = client.sizes.set(sizes);
                client.ready.store(true, Ordering::SeqCst);
                client.flush();
                Ok(client)
            }
            Err(e) => {
                client.close("The JDWP connection failed.");
                Err(e)
            }
        }
    }

    pub fn sizes(&self) -> IdSizes {
        self.sizes.get().copied().unwrap_or(DEFAULT_ID_SIZES)
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn pending(&self) -> MutexGuard<'_, HashMap<u32, Pending>> {
        self.pending.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Receive the event sets. The events that came before wait for this call.
    pub fn listen(&self, listener: impl Fn(EventSet) + Send + Sync + 'static) {
        *self.listener.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(listener));
        self.flush();
    }

    fn flush(&self) {
        if !self.ready.load(Ordering::SeqCst) || self.listener.lock().unwrap_or_else(|e| e.into_inner()).is_none() {
            return;
        }
        let held = std::mem::take(&mut *self.held.lock().unwrap_or_else(|e| e.into_inner()));
        for data in held {
            self.emit(data);
        }
    }

    fn dispatch(&self, p: Packet) {
        if p.flags & REPLY != 0 {
            let Some(tx) = self.pending().remove(&p.id) else { return };
            let r = if p.too_large {
                Err(JdwpError::new(code::TOO_LARGE))
            } else if p.error_code != 0 {
                Err(JdwpError::new(i32::from(p.error_code)))
            } else {
                Ok(p.data)
            };
            let _ = tx.send(r);
            return;
        }
        // The VM sends only Event.Composite. It expects no answer, so Moss sends none.
        if p.command_set != 64 || p.command != 100 || p.too_large {
            return;
        }
        let listening = self.listener.lock().unwrap_or_else(|e| e.into_inner()).is_some();
        if !self.ready.load(Ordering::SeqCst) || !listening {
            let mut held = self.held.lock().unwrap_or_else(|e| e.into_inner());
            if held.len() < MAX_HELD {
                held.push(p.data);
            }
            return;
        }
        self.emit(p.data);
    }

    fn emit(&self, data: Vec<u8>) {
        let Some(set) = read_event_set(data, self.sizes()) else { return };
        let listener = self.listener.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(l) = listener {
            l(set);
        }
    }

    /// Send a command. The reply data comes as a reader.
    pub async fn request(&self, command_set: u8, command: u8, build: impl FnOnce(&mut DataWriter), timeout_ms: u64) -> JResult<DataReader> {
        if self.is_closed() {
            return Err(JdwpError::new(code::CLOSED));
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) & 0x7fff_ffff;
        let mut w = DataWriter::new(self.sizes());
        build(&mut w);
        let packet = encode_packet(id, command_set, command, &w.into_bytes());
        let (tx, rx) = oneshot::channel();
        self.pending().insert(id, tx);
        {
            let mut wr = self.writer.lock().await;
            if wr.write_all(&packet).await.is_err() {
                self.pending().remove(&id);
                return Err(JdwpError::new(code::CLOSED));
            }
        }
        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(Ok(data))) => Ok(DataReader::new(data, self.sizes())),
            Ok(Ok(Err(e))) => Err(e),
            Ok(Err(_)) => Err(JdwpError::new(code::CLOSED)),
            Err(_) => {
                self.pending().remove(&id);
                Err(JdwpError::new(code::TIMEOUT))
            }
        }
    }

    async fn req(&self, set: u8, command: u8, build: impl FnOnce(&mut DataWriter)) -> JResult<DataReader> {
        self.request(set, command, build, REQUEST_MS).await
    }

    pub fn close(&self, reason: &str) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let drained: Vec<_> = self.pending().drain().collect();
        for (_, tx) in drained {
            let _ = tx.send(Err(JdwpError::with(code::CLOSED, reason.to_owned())));
        }
        self.held.lock().unwrap_or_else(|e| e.into_inner()).clear();
        if let Ok(w) = self.writer.try_lock() {
            use std::os::fd::AsRawFd;
            // SAFETY: shutdown(2) on a socket that this half owns; it has no memory effects.
            unsafe {
                libc::shutdown(w.as_ref().as_raw_fd(), libc::SHUT_RDWR);
            }
        }
        (self.on_close)(reason.to_owned());
    }

    // ---- VirtualMachine (1) ----

    /// The loaded classes with this JNI signature, for example "Lcom/shop/App;".
    pub async fn classes_by_signature(&self, signature: &str) -> JResult<Vec<ClassRef>> {
        let mut r = self.req(1, 2, |w| {
            w.string(signature);
        })
        .await?;
        let n = r.i32()?;
        let mut out = Vec::new();
        for _ in 0..n {
            out.push(ClassRef { ref_type_tag: r.u8()?, id: r.id(IdKind::RefType)?, status: r.i32()? });
        }
        Ok(out)
    }

    pub async fn all_threads(&self) -> JResult<Vec<u64>> {
        let mut r = self.req(1, 4, |_| {}).await?;
        let n = r.i32()?;
        let mut out = Vec::new();
        for _ in 0..n {
            out.push(r.id(IdKind::Object)?);
        }
        Ok(out)
    }

    pub async fn suspend(&self) -> JResult<()> {
        self.req(1, 8, |_| {}).await.map(|_| ())
    }

    pub async fn resume(&self) -> JResult<()> {
        self.req(1, 9, |_| {}).await.map(|_| ())
    }

    pub async fn capabilities(&self) -> JResult<Capabilities> {
        let mut r = self.req(1, 17, |_| {}).await?;
        let mut flags = Vec::new();
        for _ in 0..21 {
            flags.push(r.bool().unwrap_or(false));
        }
        // The order of the reply: canWatchFieldModification, canWatchFieldAccess, canGetBytecodes,
        // canGetSyntheticAttribute, canGetOwnedMonitorInfo, canGetCurrentContendedMonitor, canGetMonitorInfo...
        Ok(Capabilities { can_get_current_contended_monitor: flags[5], can_get_monitor_info: flags[6] })
    }

    // ---- ReferenceType (2), ClassType (3), ClassObjectReference (17) ----

    pub async fn signature(&self, ref_type: u64) -> JResult<String> {
        self.req(2, 1, |w| {
            w.id(IdKind::RefType, ref_type);
        })
        .await?
        .string()
    }

    pub async fn fields(&self, ref_type: u64) -> JResult<Vec<MemberInfo>> {
        self.members(2, 4, ref_type, IdKind::Field).await
    }

    pub async fn methods(&self, ref_type: u64) -> JResult<Vec<MemberInfo>> {
        self.members(2, 5, ref_type, IdKind::Method).await
    }

    async fn members(&self, set: u8, cmd: u8, ref_type: u64, kind: IdKind) -> JResult<Vec<MemberInfo>> {
        let mut r = self.req(set, cmd, |w| {
            w.id(IdKind::RefType, ref_type);
        })
        .await?;
        let n = r.i32()?;
        let mut out = Vec::new();
        for _ in 0..n {
            out.push(MemberInfo { id: r.id(kind)?, name: r.string()?, signature: r.string()?, mod_bits: r.i32()? });
        }
        Ok(out)
    }

    /// The values of static fields.
    pub async fn static_values(&self, ref_type: u64, fields: &[u64]) -> JResult<Vec<JValue>> {
        let mut r = self
            .req(2, 6, |w| {
                w.id(IdKind::RefType, ref_type).i32(fields.len() as i32);
                for f in fields {
                    w.id(IdKind::Field, *f);
                }
            })
            .await?;
        let n = r.i32()?;
        (0..n).map(|_| r.value()).collect()
    }

    /// The SourceFile attribute, for example "App.java". It fails with ABSENT_INFORMATION.
    pub async fn source_file(&self, ref_type: u64) -> JResult<String> {
        self.req(2, 7, |w| {
            w.id(IdKind::RefType, ref_type);
        })
        .await?
        .string()
    }

    /// The superclass, or 0 for java.lang.Object and interfaces.
    pub async fn superclass(&self, class_id: u64) -> JResult<u64> {
        self.req(3, 1, |w| {
            w.id(IdKind::RefType, class_id);
        })
        .await?
        .id(IdKind::RefType)
    }

    /// The type that a class object stands for.
    pub async fn reflected_type(&self, class_object: u64) -> JResult<(u8, u64)> {
        let mut r = self
            .req(17, 1, |w| {
                w.id(IdKind::Object, class_object);
            })
            .await?;
        Ok((r.u8()?, r.id(IdKind::RefType)?))
    }

    // ---- Method (6) ----

    pub async fn line_table(&self, ref_type: u64, method: u64) -> JResult<Vec<LineEntry>> {
        let mut r = self
            .req(6, 1, |w| {
                w.id(IdKind::RefType, ref_type).id(IdKind::Method, method);
            })
            .await?;
        r.i64()?;
        r.i64()?;
        let n = r.i32()?;
        let mut lines = Vec::new();
        for _ in 0..n {
            lines.push(LineEntry { index: r.i64()?, line: r.i32()? });
        }
        Ok(lines)
    }

    /// The local variables of a method. It fails with ABSENT_INFORMATION without `javac -g`.
    pub async fn variable_table(&self, ref_type: u64, method: u64) -> JResult<Vec<VariableInfo>> {
        let mut r = self
            .req(6, 2, |w| {
                w.id(IdKind::RefType, ref_type).id(IdKind::Method, method);
            })
            .await?;
        r.i32()?;
        let n = r.i32()?;
        let mut vars = Vec::new();
        for _ in 0..n {
            vars.push(VariableInfo { index: r.i64()?, name: r.string()?, signature: r.string()?, length: r.i32()?, slot: r.i32()? });
        }
        Ok(vars)
    }

    // ---- ObjectReference (9), StringReference (10), ArrayReference (13) ----

    pub async fn object_type(&self, object: u64) -> JResult<(u8, u64)> {
        let mut r = self
            .req(9, 1, |w| {
                w.id(IdKind::Object, object);
            })
            .await?;
        Ok((r.u8()?, r.id(IdKind::RefType)?))
    }

    pub async fn object_values(&self, object: u64, fields: &[u64]) -> JResult<Vec<JValue>> {
        let mut r = self
            .req(9, 2, |w| {
                w.id(IdKind::Object, object).i32(fields.len() as i32);
                for f in fields {
                    w.id(IdKind::Field, *f);
                }
            })
            .await?;
        let n = r.i32()?;
        (0..n).map(|_| r.value()).collect()
    }

    pub async fn monitor_info(&self, object: u64) -> JResult<MonitorInfo> {
        let mut r = self
            .req(9, 5, |w| {
                w.id(IdKind::Object, object);
            })
            .await?;
        let owner = r.id(IdKind::Object)?;
        let entry_count = r.i32()?;
        let n = r.i32()?;
        let mut waiters = Vec::new();
        for _ in 0..n {
            waiters.push(r.id(IdKind::Object)?);
        }
        Ok(MonitorInfo { owner, entry_count, waiters })
    }

    pub async fn string_value(&self, object: u64) -> JResult<String> {
        self.req(10, 1, |w| {
            w.id(IdKind::Object, object);
        })
        .await?
        .string()
    }

    pub async fn array_length(&self, array: u64) -> JResult<i32> {
        self.req(13, 1, |w| {
            w.id(IdKind::Object, array);
        })
        .await?
        .i32()
    }

    pub async fn array_values(&self, array: u64, first: i32, length: i32) -> JResult<Vec<JValue>> {
        self.req(13, 2, |w| {
            w.id(IdKind::Object, array).i32(first).i32(length);
        })
        .await?
        .array_region()
    }

    // ---- ThreadReference (11) ----

    pub async fn thread_name(&self, thread: u64) -> JResult<String> {
        self.req(11, 1, |w| {
            w.id(IdKind::Object, thread);
        })
        .await?
        .string()
    }

    pub async fn thread_resume(&self, thread: u64) -> JResult<()> {
        self.req(11, 3, |w| {
            w.id(IdKind::Object, thread);
        })
        .await
        .map(|_| ())
    }

    pub async fn thread_status(&self, thread: u64) -> JResult<ThreadStatusInfo> {
        let mut r = self
            .req(11, 4, |w| {
                w.id(IdKind::Object, thread);
            })
            .await?;
        let status = r.i32()?;
        Ok(ThreadStatusInfo { status, suspended: r.i32()? & 1 != 0 })
    }

    /// The frames of a suspended thread. `length` -1: all from `start`.
    pub async fn frames(&self, thread: u64, start: i32, length: i32) -> JResult<Vec<FrameInfo>> {
        let mut r = self
            .req(11, 6, |w| {
                w.id(IdKind::Object, thread).i32(start).i32(length);
            })
            .await?;
        let n = r.i32()?;
        let mut out = Vec::new();
        for _ in 0..n {
            out.push(FrameInfo { id: r.id(IdKind::Frame)?, location: r.location()? });
        }
        Ok(out)
    }

    pub async fn frame_count(&self, thread: u64) -> JResult<i32> {
        self.req(11, 7, |w| {
            w.id(IdKind::Object, thread);
        })
        .await?
        .i32()
    }

    /// The monitor that a suspended thread waits for, or 0.
    pub async fn current_contended_monitor(&self, thread: u64) -> JResult<u64> {
        let mut r = self
            .req(11, 9, |w| {
                w.id(IdKind::Object, thread);
            })
            .await?;
        r.u8()?;
        r.id(IdKind::Object)
    }

    // ---- EventRequest (15) ----

    /// Ask for events. The answer is the id of the request.
    pub async fn set_request(&self, event_kind: u8, suspend_policy: u8, modifiers: &[Modifier]) -> JResult<i32> {
        self.req(15, 1, |w| {
            w.u8(event_kind).u8(suspend_policy).i32(modifiers.len() as i32);
            for m in modifiers {
                write_modifier(w, m);
            }
        })
        .await?
        .i32()
    }

    pub async fn clear_request(&self, event_kind: u8, request_id: i32) -> JResult<()> {
        self.req(15, 2, |w| {
            w.u8(event_kind).i32(request_id);
        })
        .await
        .map(|_| ())
    }

    // ---- StackFrame (16) ----

    /// The values of local variables. `sig` is the first character of the signature of each one.
    pub async fn frame_values(&self, thread: u64, frame: u64, slots: &[(i32, u8)]) -> JResult<Vec<JValue>> {
        let mut r = self
            .req(16, 1, |w| {
                w.id(IdKind::Object, thread).id(IdKind::Frame, frame).i32(slots.len() as i32);
                for (slot, sig) in slots {
                    w.i32(*slot).u8(*sig);
                }
            })
            .await?;
        let n = r.i32()?;
        (0..n).map(|_| r.value()).collect()
    }

    /// The `this` object of a frame, or 0 in a static or native method.
    pub async fn this_object(&self, thread: u64, frame: u64) -> JResult<u64> {
        let mut r = self
            .req(16, 3, |w| {
                w.id(IdKind::Object, thread).id(IdKind::Frame, frame);
            })
            .await?;
        r.u8()?;
        r.id(IdKind::Object)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packets_in_pieces_and_too_large() {
        let a = encode_packet(7, 1, 7, &[1, 2, 3]);
        let b = encode_reply(8, 0, &[9]);
        let all: Vec<u8> = a.iter().chain(b.iter()).copied().collect();
        let mut r = PacketReader::default();
        let mut got = Vec::new();
        for c in all.chunks(5) {
            got.extend(r.push(c).unwrap());
        }
        assert_eq!(got.len(), 2);
        assert_eq!((got[0].id, got[0].command_set, got[0].command, got[0].data.clone()), (7, 1, 7, vec![1, 2, 3]));
        assert_eq!((got[1].id, got[1].flags, got[1].data.clone()), (8, REPLY, vec![9]));
        // A packet over the limit is skipped, in pieces too; the next one is read.
        let mut r = PacketReader::new(20);
        let big = encode_packet(1, 1, 1, &[0u8; 100]);
        let next = encode_packet(2, 1, 1, &[5]);
        let mut got = Vec::new();
        got.extend(r.push(&big[..30]).unwrap());
        got.extend(r.push(&big[30..]).unwrap());
        got.extend(r.push(&next).unwrap());
        assert!(got[0].too_large && got[0].id == 1);
        assert_eq!((got[1].id, got[1].too_large), (2, false));
        // A bad length is an error.
        assert!(PacketReader::default().push(&[0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0]).is_err());
    }

    #[test]
    fn modified_utf8() {
        assert_eq!(decode_modified_utf8(b"plain"), "plain");
        // NUL as C0 80, and a character above U+FFFF as two 3-byte surrogates.
        assert_eq!(decode_modified_utf8(&[b'a', 0xc0, 0x80, b'b']), "a\u{0}b");
        assert_eq!(decode_modified_utf8(&[0xed, 0xa0, 0xbd, 0xed, 0xb8, 0x80]), "\u{1F600}");
    }

    #[test]
    fn values_and_ids() {
        let mut w = DataWriter::new(IdSizes { object: 4, ..DEFAULT_ID_SIZES });
        w.u8(b'I').i32(-5).u8(b'L').id(IdKind::Object, 0x01020304).u8(b'Z').bool(true).u8(b'D').i64(1.5f64.to_bits() as i64);
        let mut r = DataReader::new(w.into_bytes(), IdSizes { object: 4, ..DEFAULT_ID_SIZES });
        assert_eq!(r.value().unwrap(), JValue::Int(-5));
        assert_eq!(r.value().unwrap(), JValue::Object { tag: b'L', id: 0x01020304 });
        assert_eq!(r.value().unwrap(), JValue::Bool(true));
        assert_eq!(r.value().unwrap(), JValue::Double(1.5));
        assert!(r.value().is_err());
        let mut r = DataReader::new(vec![b'?'], DEFAULT_ID_SIZES);
        assert_eq!(r.value().unwrap_err().code, code::BAD_PACKET);
    }

    #[test]
    fn event_sets() {
        let sizes = DEFAULT_ID_SIZES;
        let mut w = DataWriter::new(sizes);
        w.u8(suspend::ALL).i32(2);
        w.u8(event::BREAKPOINT).i32(5).id(IdKind::Object, 11).location(&Location { type_tag: 1, class_id: 2, method_id: 3, index: 4 });
        w.u8(event::THREAD_START).i32(6).id(IdKind::Object, 12);
        let set = read_event_set(w.into_bytes(), sizes).unwrap();
        assert_eq!(set.suspend_policy, suspend::ALL);
        assert!(matches!(&set.events[0], JdwpEvent::Breakpoint { request_id: 5, thread: 11, location } if location.index == 4));
        assert!(matches!(&set.events[1], JdwpEvent::ThreadStart { request_id: 6, thread: 12 }));
        // An unknown kind ends the list; a short packet gives the events so far.
        let mut w = DataWriter::new(sizes);
        w.u8(0).i32(2).u8(event::VM_DEATH).i32(1).u8(77).i32(2);
        let set = read_event_set(w.into_bytes(), sizes).unwrap();
        assert_eq!(set.events.len(), 2);
        assert!(matches!(set.events[1], JdwpEvent::Unknown { event_kind: 77, .. }));
        let mut w = DataWriter::new(sizes);
        w.u8(0).i32(3).u8(event::VM_DEATH).i32(1).u8(event::BREAKPOINT).i32(2);
        assert_eq!(read_event_set(w.into_bytes(), sizes).unwrap().events.len(), 1);
    }
}
