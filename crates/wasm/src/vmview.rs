//! What the VM emulator panel draws beside the program: every memory segment
//! of the current function, the global stack cut into call frames, and what
//! the next command will read, write and do, in words.
//!
//! All of it is computed from the VM's own records (its shadow call frames
//! and the linked program), never by scanning RAM, because `vm.state` is
//! asked for many times a second while a program runs.

use std::collections::HashMap;

use n2t_jack::ast::SubroutineKind;
use n2t_vm::{
    BuiltinFrame, CallFrame, CallTarget, EntryPoint, Op, Program, RAM_LEN, SegmentAccess, Vm,
};
use serde_json::{Value, json};

/// Words of the global stack shown at most: the newest ones.
const GLOBAL_STACK_SHOWN: i32 = 512;
const STACK_START: i32 = 256;
/// One past the last word of the stack (`RAM[2047]`): the highest valid SP.
const STACK_END: i32 = 2048;
/// Words (and names) of one segment sent at most; `length` says how many it has.
pub const SEGMENT_SHOWN: usize = 64;
/// Fewest and most words shown of `this` and `that`.
const POINTED_MIN: u16 = 2;
const POINTED_MAX: u16 = 16;
const FRAME_LABELS: [&str; 5] = [
    "return address",
    "saved LCL",
    "saved ARG",
    "saved THIS",
    "saved THAT",
];

/// Segment slots in [`Uses`].
const LOCAL: usize = 0;
const ARGUMENT: usize = 1;
const THIS: usize = 2;
const THAT: usize = 3;

/// For each of `local`, `argument`, `this` and `that`: one more than the
/// highest index the code uses (0 when it uses none).
type Uses = [u16; 4];

/// The Jack names of one subroutine's arguments and local variables.
#[derive(Debug, Default)]
struct Names {
    arguments: Vec<Option<String>>,
    locals: Vec<Option<String>>,
}

/// Facts about the loaded program that do not change while it runs.
#[derive(Debug, Default)]
pub struct ProgramFacts {
    by_function: Vec<Uses>,
    by_file: Vec<Uses>,
    /// By function name (`Main.fib`), for classes compiled from Jack.
    names: HashMap<String, Names>,
}

impl ProgramFacts {
    /// `jack_sources` are the Jack texts of the classes compiled from Jack.
    pub fn new<'a>(program: &Program, jack_sources: impl IntoIterator<Item = &'a str>) -> Self {
        let mut by_function = vec![Uses::default(); program.functions().len()];
        let mut by_file = vec![Uses::default(); program.files().len()];
        for (op, meta) in program.ops().iter().zip(program.meta()) {
            let (slot, index) = match *op {
                Op::PushLocal(i) | Op::PopLocal(i) => (LOCAL, i),
                Op::PushArgument(i) | Op::PopArgument(i) => (ARGUMENT, i),
                Op::PushThis(i) | Op::PopThis(i) => (THIS, i),
                Op::PushThat(i) | Op::PopThat(i) => (THAT, i),
                _ => continue,
            };
            let count = index.saturating_add(1);
            if let Some(uses) = by_file.get_mut(meta.file_idx as usize) {
                uses[slot] = uses[slot].max(count);
            }
            if let Some(uses) = meta.func_id.and_then(|f| by_function.get_mut(f as usize)) {
                uses[slot] = uses[slot].max(count);
            }
        }
        let mut names = HashMap::new();
        for source in jack_sources {
            let parsed = n2t_jack::parse(source);
            let Some(class) = parsed.class else { continue };
            let Some(class_name) = class.name else {
                continue;
            };
            for sub in class.subroutines {
                let Some(name) = sub.name else { continue };
                let mut arguments = Vec::new();
                if sub.kind == SubroutineKind::Method {
                    arguments.push(Some("this".to_string()));
                }
                arguments.extend(
                    sub.params
                        .into_iter()
                        .map(|p| p.name.map(|ident| ident.name)),
                );
                let locals = sub
                    .locals
                    .into_iter()
                    .flat_map(|dec| dec.names)
                    .map(|ident| Some(ident.name))
                    .collect();
                names.insert(
                    format!("{}.{}", class_name.name, name.name),
                    Names { arguments, locals },
                );
            }
        }
        Self {
            by_function,
            by_file,
            names,
        }
    }
}

/// `"sysinit"`, `"builtin"` or `"fragment"`: how the program starts.
pub fn entry(program: &Program) -> &'static str {
    match program.entry_point() {
        EntryPoint::UserSysInit { .. } => "sysinit",
        EntryPoint::BuiltinSysInit { .. } => "builtin",
        EntryPoint::StartOfProgram { .. } => "fragment",
    }
}

fn word(value: i16) -> u64 {
    u64::from(value as u16)
}

/// `count` words of RAM from `base`, as unsigned words, clamped to RAM.
fn words(vm: &Vm, base: u16, count: usize) -> Vec<u64> {
    let start = usize::from(base).min(RAM_LEN);
    let end = start.saturating_add(count).min(RAM_LEN);
    vm.ram_slice()[start..end]
        .iter()
        .map(|&v| word(v))
        .collect()
}

/// A segment of `length` words from `base`: at most [`SEGMENT_SHOWN`] of
/// them in `values`, and `length` for all of them.
fn segment(vm: &Vm, base: u16, length: usize) -> Value {
    json!({
        "base": base,
        "length": length,
        "values": words(vm, base, length.min(SEGMENT_SHOWN)),
    })
}

/// The function the next command belongs to, its file, and its frame.
struct Here<'a> {
    func_id: Option<u32>,
    file_idx: Option<u32>,
    /// The top call frame, if it is the current function's.
    frame: Option<&'a CallFrame>,
}

fn here<'a>(vm: &Vm, frames: &'a [CallFrame]) -> Here<'a> {
    // Past the end of a fragment, it is still the fragment's memory.
    let all = vm.program().meta();
    let meta = all.get(vm.pc()).or_else(|| all.last());
    let func_id = meta.and_then(|m| m.func_id);
    let name = func_id.and_then(|f| vm.program().functions().get(f as usize));
    let frame = frames
        .last()
        .filter(|top| name.is_some_and(|info| info.name == top.function));
    Here {
        func_id,
        file_idx: meta.map(|m| m.file_idx),
        frame,
    }
}

impl ProgramFacts {
    fn uses(&self, here: &Here<'_>) -> Uses {
        match (here.func_id, here.file_idx) {
            (Some(f), _) => self.by_function.get(f as usize).copied(),
            (None, Some(file)) => self.by_file.get(file as usize).copied(),
            _ => None,
        }
        .unwrap_or_default()
    }

    fn function_uses(&self, program: &Program, name: &str) -> Uses {
        program
            .functions()
            .iter()
            .position(|f| f.name == name)
            .and_then(|i| self.by_function.get(i).copied())
            .unwrap_or_default()
    }
}

/// `count` names for a segment, padded with `null`.
fn names_for(names: &[Option<String>], count: usize) -> Value {
    let list: Vec<Value> = (0..count)
        .map(|i| {
            names
                .get(i)
                .cloned()
                .flatten()
                .map_or(Value::Null, Value::from)
        })
        .collect();
    Value::Array(list)
}

/// The built-in OS function the next step carries on with, if any.
fn waiting_builtin(builtins: &[BuiltinFrame]) -> Option<&BuiltinFrame> {
    builtins.iter().find(|b| b.waiting)
}

/// The `segments` object of `vm.state`.
///
/// `local` and `argument` are those of the function the next command
/// belongs to. While a built-in it called is waiting (`Keyboard.readChar`),
/// `LCL` and `ARG` hold the built-in's own frame, so the cards show the
/// caller's, saved in that frame; `frame` says whose they are.
pub fn segments(vm: &Vm, facts: &ProgramFacts, frames: &[CallFrame]) -> Value {
    let here = here(vm, frames);
    let uses = facts.uses(&here);
    let builtins = vm.builtin_frames();
    let waiting = waiting_builtin(&builtins);
    let local_count = match here.frame {
        Some(frame) => usize::from(frame.local_count),
        None => usize::from(uses[LOCAL]),
    };
    let argument_count = match here.frame {
        Some(frame) if frame.called => usize::from(frame.argument_count),
        _ => usize::from(uses[ARGUMENT]),
    };
    // The call stack already reads the caller's pointers from a waiting
    // built-in's frame.
    let (local_base, argument_base) = match (here.frame, waiting) {
        (Some(frame), _) => (frame.local_base, frame.argument_base),
        (None, Some(builtin)) if builtin.local_base >= 4 => {
            let saved = |offset: u16| vm.ram(builtin.local_base - offset).max(0) as u16;
            (saved(4), saved(3))
        }
        _ => (vm.local() as u16, vm.argument() as u16),
    };
    let mut local = segment(vm, local_base, local_count);
    let mut argument = segment(vm, argument_base, argument_count);
    let function = here
        .func_id
        .and_then(|f| vm.program().functions().get(f as usize));
    if let Some(names) = function.and_then(|f| facts.names.get(&f.name)) {
        local["names"] = names_for(
            &names.locals,
            local["values"].as_array().map_or(0, Vec::len),
        );
        argument["names"] = names_for(
            &names.arguments,
            argument["values"].as_array().map_or(0, Vec::len),
        );
    }
    let pointed = |base: i16, used: u16| {
        let base = base as u16;
        let count = if base == 0 && used == 0 {
            0
        } else {
            used.clamp(POINTED_MIN, POINTED_MAX)
        };
        segment(vm, base, usize::from(count))
    };
    let file = here
        .file_idx
        .and_then(|f| vm.program().files().get(f as usize));
    let statics = file.map_or(Value::Null, |file| {
        let mut statics = segment(vm, file.static_base, usize::from(file.static_count));
        statics["file"] = json!(file.stem);
        statics
    });
    json!({
        "local": local,
        "argument": argument,
        "this": pointed(vm.this(), uses[THIS]),
        "that": pointed(vm.that(), uses[THAT]),
        "pointer": { "base": 3, "length": 2, "values": [word(vm.this()), word(vm.that())] },
        "temp": segment(vm, 5, 8),
        "static": statics,
        "frame": {
            "function": function.map(|f| f.name.clone()),
            "builtin": waiting.map(|b| b.function),
        },
    })
}

/// Cuts `start..end` into regions in address order; what no frame accounts
/// for is filled with the current filler (`setup` below the first frame,
/// then the working stack of the function below).
struct Regions {
    end: i32,
    pos: i32,
    filler: (&'static str, Option<String>),
    list: Vec<Value>,
}

impl Regions {
    fn fill_to(&mut self, to: i32) {
        let to = to.min(self.end);
        if to > self.pos {
            self.list.push(json!({
                "kind": self.filler.0,
                "start": self.pos,
                "length": to - self.pos,
                "offset": 0,
                "function": self.filler.1,
            }));
            self.pos = to;
        }
    }

    /// A region of `len` words from `from`; what lies before the words
    /// shown (or under an earlier region) is cut off, and `offset` says how
    /// many words were.
    fn add(&mut self, kind: &str, from: i32, len: i32, function: &str, labels: Option<&[&str]>) {
        let start = from.max(self.pos);
        let to = from.saturating_add(len).min(self.end);
        if to <= start {
            return;
        }
        self.fill_to(start);
        let mut region = json!({
            "kind": kind,
            "start": start,
            "length": to - start,
            "offset": start - from,
            "function": function,
        });
        if let Some(labels) = labels {
            region["labels"] = json!(labels[(start - from) as usize..(to - from) as usize]);
        }
        self.list.push(region);
        self.pos = to;
    }
}

/// One frame laid out on the stack, in the order frames are drawn.
enum Layout<'a> {
    Program(&'a CallFrame),
    Builtin(&'a BuiltinFrame),
}

impl Layout<'_> {
    /// The lowest word that belongs to the frame.
    fn first_word(&self) -> u16 {
        match self {
            Layout::Program(frame) if frame.called => frame.frame_argument_base,
            Layout::Program(frame) => frame.frame_argument_base.min(frame.entry_sp),
            Layout::Builtin(builtin) => builtin.argument_base,
        }
    }
}

/// The `globalStack` object of `vm.state`.
///
/// Frames are drawn where their call laid them out (the `LCL` and `ARG` it
/// set), so changing a register does not move them. `spInvalid` is `true`
/// when SP is outside the stack (256..=2048); then nothing is shown.
pub fn global_stack(vm: &Vm, facts: &ProgramFacts, frames: &[CallFrame]) -> Value {
    let sp = i32::from(vm.sp());
    if !(STACK_START..=STACK_END).contains(&sp) {
        return json!({
            "start": STACK_START,
            "sp": word(vm.sp()),
            "spInvalid": true,
            "truncated": false,
            "values": [],
            "regions": [],
        });
    }
    let end = sp;
    let truncated = end - STACK_START > GLOBAL_STACK_SHOWN;
    let start = if truncated {
        end - GLOBAL_STACK_SHOWN
    } else {
        STACK_START
    };
    let values: Vec<u64> = vm.ram_slice()[start as usize..end as usize]
        .iter()
        .map(|&v| word(v))
        .collect();
    let mut regions = Regions {
        end,
        pos: start,
        // A fragment outside any function works on the whole stack; a
        // function the script is about to enter finds it set up.
        filler: (
            if frames.is_empty() && here(vm, frames).func_id.is_none() {
                "working"
            } else {
                "setup"
            },
            None,
        ),
        list: Vec::new(),
    };
    let builtins = vm.builtin_frames();
    let mut layout: Vec<Layout<'_>> = frames.iter().map(Layout::Program).collect();
    layout.extend(builtins.iter().map(Layout::Builtin));
    // A built-in sits above the frame that called it, below the program's
    // function it called in turn (stable: ties keep call order).
    layout.sort_by_key(Layout::first_word);
    for item in layout {
        match item {
            Layout::Program(frame) => {
                let name = frame.function.as_str();
                let local_base = i32::from(frame.frame_local_base);
                let argument_base = i32::from(frame.frame_argument_base);
                if frame.called {
                    regions.add(
                        "argument",
                        argument_base,
                        i32::from(frame.argument_count),
                        name,
                        None,
                    );
                    regions.add("frame", local_base - 5, 5, name, Some(&FRAME_LABELS));
                } else {
                    // Entered without a `call`: the words below its locals
                    // are whatever the script set up; its arguments are the
                    // ones it uses.
                    let count = facts.function_uses(vm.program(), name)[ARGUMENT];
                    regions.add("argument", argument_base, i32::from(count), name, None);
                    regions.fill_to(i32::from(frame.entry_sp));
                }
                regions.add(
                    "local",
                    local_base,
                    i32::from(frame.local_count),
                    name,
                    None,
                );
                regions.filler = ("working", Some(name.to_string()));
            }
            Layout::Builtin(builtin) => {
                let name = format!("{} (built-in)", builtin.function);
                let local_base = i32::from(builtin.local_base);
                let argument_base = i32::from(builtin.argument_base);
                regions.add(
                    "argument",
                    argument_base,
                    local_base - 5 - argument_base,
                    &name,
                    None,
                );
                regions.add("frame", local_base - 5, 5, &name, Some(&FRAME_LABELS));
                regions.filler = ("working", Some(name));
            }
        }
    }
    regions.fill_to(end);
    json!({
        "start": start,
        "sp": sp,
        "spInvalid": false,
        "truncated": truncated,
        "values": values,
        "regions": regions.list,
    })
}

/// The command as the student wrote it, without its comment.
fn clean(instruction: &str) -> String {
    let code = instruction.split("//").next().unwrap_or_default();
    code.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn plural(count: u16, one: &str, many: &str) -> String {
    if count == 1 {
        format!("1 {one}")
    } else {
        format!("{count} {many}")
    }
}

/// `touches` and `explain` for the next command. `instruction` is its line
/// of VM code.
///
/// `touches` is `{reads, writes, segment, index, kind}`: the RAM addresses
/// the command reads and writes, the segment word it names, and `kind`
/// (`push`, `pop`, `arith`, `call`, `function`, `return`, `jump`, or `null`
/// for a label), which tells a write at SP that pushes an operand from one
/// that sets up locals (`function`) or saves a frame (`call`). It is `null`
/// when the command will fail, or does nothing (`push pointer 2`): the
/// VM's own checks decide ([`Vm::check_next`]), and `explain` says why.
pub fn next_command(vm: &Vm, instruction: &str) -> (Value, String) {
    if vm.is_halted() {
        return (Value::Null, String::new());
    }
    if vm.boot_pending() {
        return (
            Value::Null,
            "Sys.init (built-in): set up the operating system, then call Main.main".to_string(),
        );
    }
    if vm.builtin_running() {
        return (
            Value::Null,
            "a built-in OS function is still running: it waits for a key or for time to pass"
                .to_string(),
        );
    }
    let program = vm.program();
    let Some(&op) = program.ops().get(vm.pc()) else {
        return (Value::Null, String::new());
    };
    let text = clean(instruction);
    let prefix = if text.is_empty() {
        String::new()
    } else {
        format!("{text}: ")
    };
    let access = match vm.check_next() {
        Ok(access) => access,
        Err(error) => {
            return (
                Value::Null,
                format!("{prefix}this command fails — the VM will stop with: {error}"),
            );
        }
    };
    if access == Some(SegmentAccess::Ignored) {
        return (
            Value::Null,
            format!(
                "{prefix}does nothing — `pointer` has only 0 (THIS) and 1 (THAT), so the VM ignores this command"
            ),
        );
    }
    let ram = |address: i32| -> i16 {
        usize::try_from(address)
            .ok()
            .and_then(|a| vm.ram_slice().get(a).copied())
            .unwrap_or(0)
    };
    let sp = i32::from(vm.sp());
    let local = i32::from(vm.local());
    let argument = i32::from(vm.argument());
    let static_base = program
        .meta()
        .get(vm.pc())
        .and_then(|m| program.files().get(m.file_idx as usize))
        .map_or(16, |f| i32::from(f.static_base));
    let touches = |reads: Vec<i32>,
                   writes: Vec<i32>,
                   segment: Option<&str>,
                   index: Option<i32>,
                   kind: Option<&str>| {
        json!({ "reads": reads, "writes": writes, "segment": segment, "index": index, "kind": kind })
    };
    // A memory segment's word: (segment, index, address), as validated.
    let address = match access {
        Some(SegmentAccess::Ram(address)) => i32::from(address),
        _ => 0,
    };
    let place = match op {
        Op::PushLocal(i) | Op::PopLocal(i) => Some(("local", i32::from(i))),
        Op::PushArgument(i) | Op::PopArgument(i) => Some(("argument", i32::from(i))),
        Op::PushThis(i) | Op::PopThis(i) => Some(("this", i32::from(i))),
        Op::PushThat(i) | Op::PopThat(i) => Some(("that", i32::from(i))),
        Op::PushTemp(i) | Op::PopTemp(i) => Some(("temp", i32::from(i))),
        Op::PushPointer(i) | Op::PopPointer(i) => Some(("pointer", i32::from(i))),
        Op::PushStatic(a) | Op::PopStatic(a) => Some(("static", i32::from(a) - static_base)),
        _ => None,
    };
    let what = |segment: &str, index: i32| -> String {
        if segment == "pointer" {
            let register = if index == 0 { "THIS" } else { "THAT" };
            format!("pointer {index} ({register} = {})", ram(address))
        } else {
            format!("{segment} {index} (RAM[{address}] = {})", ram(address))
        }
    };
    let top = ram(sp - 1);
    let second = ram(sp - 2);
    let (touched, sentence) = match op {
        Op::PushConstant(c) => (
            touches(
                vec![],
                vec![sp],
                Some("constant"),
                Some(i32::from(c)),
                Some("push"),
            ),
            format!("put {c} on the stack"),
        ),
        Op::PushLocal(_)
        | Op::PushArgument(_)
        | Op::PushThis(_)
        | Op::PushThat(_)
        | Op::PushTemp(_)
        | Op::PushPointer(_)
        | Op::PushStatic(_) => {
            let (segment, index) = place.expect("a push has a place");
            (
                touches(
                    vec![address],
                    vec![sp],
                    Some(segment),
                    Some(index),
                    Some("push"),
                ),
                format!("copy {} onto the stack", what(segment, index)),
            )
        }
        Op::PopLocal(_)
        | Op::PopArgument(_)
        | Op::PopThis(_)
        | Op::PopThat(_)
        | Op::PopTemp(_)
        | Op::PopPointer(_)
        | Op::PopStatic(_) => {
            let (segment, index) = place.expect("a pop has a place");
            let into = match (segment, index) {
                ("pointer", 0) => format!("THIS (RAM[3]), so `this` starts at {top}"),
                ("pointer", _) => format!("THAT (RAM[4]), so `that` starts at {top}"),
                _ => format!("{segment} {index} (RAM[{address}])"),
            };
            (
                touches(
                    vec![sp - 1],
                    vec![address],
                    Some(segment),
                    Some(index),
                    Some("pop"),
                ),
                format!("move the top of the stack ({top}) into {into}"),
            )
        }
        Op::Add | Op::Sub | Op::Eq | Op::Gt | Op::Lt | Op::And | Op::Or => {
            let result = match op {
                Op::Add => "their sum".to_string(),
                Op::Sub => "the first minus the second".to_string(),
                Op::And => "their bitwise And".to_string(),
                Op::Or => "their bitwise Or".to_string(),
                Op::Eq => "true (-1) if they are equal, else false (0)".to_string(),
                Op::Gt => {
                    "true (-1) if the first is greater than the second, else false (0)".to_string()
                }
                _ => "true (-1) if the first is less than the second, else false (0)".to_string(),
            };
            (
                touches(
                    vec![sp - 1, sp - 2],
                    vec![sp - 2],
                    None,
                    None,
                    Some("arith"),
                ),
                format!("replace the two top values ({second}, {top}) with {result}"),
            )
        }
        Op::Neg | Op::Not => (
            touches(vec![sp - 1], vec![sp - 1], None, None, Some("arith")),
            format!(
                "replace the top value ({top}) with its {}",
                if op == Op::Neg {
                    "negation"
                } else {
                    "bitwise Not"
                }
            ),
        ),
        Op::Label => (
            touches(vec![], vec![], None, None, None),
            "only marks a place to jump to; nothing happens".to_string(),
        ),
        Op::Goto(_) => {
            let label = text.split(' ').nth(1).unwrap_or("the label").to_string();
            (
                touches(vec![], vec![], None, None, Some("jump")),
                format!("jump to {label}"),
            )
        }
        Op::IfGoto(_) => {
            let label = text.split(' ').nth(1).unwrap_or("the label").to_string();
            let outcome = if top == 0 {
                "it is 0, so go on".to_string()
            } else {
                format!("it is {top}, so jump")
            };
            (
                touches(vec![sp - 1], vec![], None, None, Some("jump")),
                format!("pop the top ({top}); jump to {label} if it is not 0 — {outcome}"),
            )
        }
        Op::Function { func_id, n_locals } => {
            let name = program
                .functions()
                .get(func_id as usize)
                .map_or("the function", |f| f.name.as_str());
            // Checked: SP + n_locals stays within the stack.
            let writes = (sp..sp + i32::from(n_locals)).collect();
            let sentence = if n_locals == 0 {
                format!("start {name}; it has no local variables")
            } else {
                format!(
                    "start {name} with {} set to 0",
                    plural(n_locals, "local", "locals")
                )
            };
            (
                touches(vec![], writes, None, None, Some("function")),
                sentence,
            )
        }
        Op::Call { target, n_args, .. } => {
            let n = i32::from(n_args);
            match target {
                CallTarget::Builtin(builtin) => (
                    Value::Null,
                    format!(
                        "run the built-in {} on {} and leave its result in their place",
                        builtin.name(),
                        if n_args == 0 {
                            "no arguments".to_string()
                        } else {
                            format!(
                                "the {} on the stack",
                                plural(n_args, "argument", "arguments")
                            )
                        }
                    ),
                ),
                _ => {
                    let name = match target {
                        CallTarget::User { func_id, .. } => program
                            .functions()
                            .get(func_id as usize)
                            .map_or("the function", |f| f.name.as_str()),
                        _ => text.split(' ').nth(1).unwrap_or("the function"),
                    };
                    let arguments = if n_args == 0 {
                        "set ARG to the top of the stack (there are no arguments)".to_string()
                    } else {
                        format!("set ARG to the {}", plural(n_args, "argument", "arguments"))
                    };
                    // Checked: SP - n_args is not below 0, SP + 5 within the stack.
                    (
                        touches(
                            (sp - n..sp).collect(),
                            (sp..sp + 5).collect(),
                            None,
                            None,
                            Some("call"),
                        ),
                        format!(
                            "save the return address, LCL, ARG, THIS and THAT, {arguments}, jump to {name}"
                        ),
                    )
                }
            }
        }
        Op::Return => {
            let mut reads = vec![sp - 1];
            reads.extend(local - 5..local);
            (
                touches(reads, vec![argument], None, None, Some("return")),
                format!(
                    "put the return value ({top}) into argument 0, restore the caller's pointers and jump back"
                ),
            )
        }
    };
    (touched, format!("{prefix}{sentence}"))
}
