//! What `vm.state` tells the VM emulator panel beyond registers and the stack
//! top (`entry`, `segments`, `globalStack`, `touches`, `explain`), and
//! `test.open`'s `stopBeforeStep`: running a script's setup, then carrying on
//! in the VM emulator with that setup, also after `vm.reset`.

use std::sync::Arc;

use n2t_core::host::MemoryHost;
use n2t_wasm::Engine;
use serde_json::{Value, json};

const DIR: &str = "C:/Users/me/nand2tetris/view";

fn engine() -> (Engine, Arc<MemoryHost>) {
    let host = Arc::new(MemoryHost::new());
    (Engine::new(host.clone()), host)
}

fn call(engine: &mut Engine, request: Value) -> Value {
    serde_json::from_str(&engine.call(&request.to_string())).unwrap()
}

fn register(state: &Value, name: &str) -> Value {
    state["registers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["name"] == name)
        .unwrap_or_else(|| panic!("no register {name} in {state}"))["value"]
        .clone()
}

/// Runs a test session until it stops for any reason but its budget.
fn run(engine: &mut Engine, session: &Value) -> Value {
    for _ in 0..10_000 {
        let status = call(
            engine,
            json!({"op": "test.run", "session": session, "budget": 50}),
        );
        if status["reason"] != "budget" {
            return status;
        }
    }
    panic!("the script did not stop");
}

fn step(engine: &mut Engine, session: &Value) -> Value {
    let state = call(engine, json!({"op": "vm.step", "session": session}));
    assert!(state["error"].is_null(), "{state}");
    state
}

/// Steps until `done` holds, at most 200 commands.
fn step_until(engine: &mut Engine, session: &Value, done: impl Fn(&Value) -> bool) -> Value {
    for _ in 0..200 {
        let state = step(engine, session);
        if done(&state) {
            return state;
        }
    }
    panic!("never got there");
}

/// The regions of the global stack as `(kind, start, length, function)`.
fn regions(state: &Value) -> Vec<(String, u64, u64, Value)> {
    state["globalStack"]["regions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            (
                r["kind"].as_str().unwrap().to_string(),
                r["start"].as_u64().unwrap(),
                r["length"].as_u64().unwrap(),
                r["function"].clone(),
            )
        })
        .collect()
}

fn region(kind: &str, start: u64, length: u64, function: Value) -> (String, u64, u64, Value) {
    (kind.to_string(), start, length, function)
}

// ---------------------------------------------------------------------------
// A fragment set up by its script
// ---------------------------------------------------------------------------

const FRAG_VM: &str = "\
push constant 10
pop local 0
push argument 1
push constant 3
add
pop that 1
push constant 0
if-goto END
push static 2
pop temp 3
label END
";

const FRAG_TST: &str = "\
load Frag.vm,
output-file Frag.out,
output-list RAM[0]%D1.6.1;
echo \"setting up\",
set sp 256,
set local 300,
set argument 400,
set this 3000,
set that 3010,
set argument[1] 4,
set RAM[18] 7;
repeat 11 {
  vmstep;
}
output;
";

fn open_frag(engine: &mut Engine, host: &MemoryHost) -> Value {
    host.insert(&format!("{DIR}/Frag.vm"), FRAG_VM);
    host.insert(&format!("{DIR}/Frag.tst"), FRAG_TST);
    let opened = call(
        engine,
        json!({"op": "test.open", "path": format!("{DIR}/Frag.tst"),
               "writeOutput": false, "stopBeforeStep": true}),
    );
    assert!(opened["error"].is_null(), "{opened}");
    opened["session"].clone()
}

#[test]
fn a_fragment_runs_its_script_setup_and_keeps_it_across_reset() {
    let (mut engine, host) = engine();
    let test = open_frag(&mut engine, &host);
    let status = run(&mut engine, &test);
    assert_eq!(status["state"], "suspended", "{status}");
    assert_eq!(status["reason"], "setup");
    // Stopped before the `vmstep` in the loop, which has not run.
    let vmstep_line = FRAG_TST.lines().position(|l| l.contains("vmstep")).unwrap();
    assert_eq!(status["next"]["startLine"], vmstep_line, "{status}");

    let promoted = call(
        &mut engine,
        json!({"op": "test.promote", "session": test, "ram": [256, 2]}),
    );
    assert!(promoted["error"].is_null(), "{promoted}");
    let session = promoted["session"].clone();
    let state = &promoted["state"];
    assert_eq!(state["entry"], "fragment");
    assert_eq!(state["setupScript"], format!("{DIR}/Frag.tst"));
    assert_eq!(register(state, "SP"), 256);
    assert_eq!(register(state, "LCL"), 300);
    assert_eq!(register(state, "ARG"), 400);
    let segments = &state["segments"];
    // Lengths from what the fragment uses: local 0, argument 1, that 1.
    assert_eq!(
        segments["local"],
        json!({"base": 300, "length": 1, "values": [0]})
    );
    assert_eq!(
        segments["argument"],
        json!({"base": 400, "length": 2, "values": [0, 4]})
    );
    assert_eq!(
        segments["this"],
        json!({"base": 3000, "length": 2, "values": [0, 0]})
    );
    assert_eq!(
        segments["that"],
        json!({"base": 3010, "length": 2, "values": [0, 0]})
    );
    assert_eq!(
        segments["pointer"],
        json!({"base": 3, "length": 2, "values": [3000, 3010]})
    );
    assert_eq!(segments["temp"]["base"], 5);
    assert_eq!(segments["temp"]["length"], 8);
    assert_eq!(segments["temp"]["values"].as_array().unwrap().len(), 8);
    assert_eq!(
        segments["static"],
        json!({"base": 16, "length": 3, "values": [0, 0, 7], "file": "Frag"})
    );
    assert_eq!(
        segments["frame"],
        json!({"function": null, "builtin": null})
    );
    assert_eq!(
        state["globalStack"],
        json!({"start": 256, "sp": 256, "spInvalid": false, "truncated": false,
               "values": [], "regions": []})
    );
    assert_eq!(
        state["touches"],
        json!({"reads": [], "writes": [256], "segment": "constant", "index": 10, "kind": "push"})
    );
    assert_eq!(state["explain"], "push constant 10: put 10 on the stack");

    let state = step(&mut engine, &session);
    assert_eq!(state["globalStack"]["values"], json!([10]));
    assert_eq!(regions(&state), [region("working", 256, 1, Value::Null)]);
    assert_eq!(
        state["touches"],
        json!({"reads": [256], "writes": [300], "segment": "local", "index": 0, "kind": "pop"})
    );
    assert_eq!(
        state["explain"],
        "pop local 0: move the top of the stack (10) into local 0 (RAM[300])"
    );
    let state = step(&mut engine, &session);
    assert_eq!(state["segments"]["local"]["values"], json!([10]));
    assert_eq!(
        state["explain"],
        "push argument 1: copy argument 1 (RAM[401] = 4) onto the stack"
    );
    assert_eq!(state["touches"]["reads"], json!([401]));
    step(&mut engine, &session);
    let state = step(&mut engine, &session);
    assert_eq!(
        state["explain"],
        "add: replace the two top values (4, 3) with their sum"
    );
    assert_eq!(
        state["touches"],
        json!({"reads": [257, 256], "writes": [256], "segment": null, "index": null, "kind": "arith"})
    );
    let state = step(&mut engine, &session);
    assert_eq!(
        state["explain"],
        "pop that 1: move the top of the stack (7) into that 1 (RAM[3011])"
    );
    step(&mut engine, &session);
    let state = step(&mut engine, &session);
    assert_eq!(
        state["explain"],
        "if-goto END: pop the top (0); jump to END if it is not 0 — it is 0, so go on"
    );
    assert_eq!(state["touches"]["reads"], json!([256]));
    let state = step(&mut engine, &session);
    assert_eq!(state["segments"]["that"]["values"], json!([0, 7]));
    assert_eq!(
        state["explain"],
        "push static 2: copy static 2 (RAM[18] = 7) onto the stack"
    );

    // A reset reloads the program and sets it up again the same way.
    let reset = call(&mut engine, json!({"op": "vm.reset", "session": session}));
    assert!(reset["error"].is_null(), "{reset}");
    assert_eq!(reset["setupScript"], format!("{DIR}/Frag.tst"));
    assert_eq!(register(&reset, "SP"), 256);
    assert_eq!(register(&reset, "LCL"), 300);
    assert_eq!(register(&reset, "THAT"), 3010);
    assert_eq!(reset["segments"]["local"]["values"], json!([0]));
    assert_eq!(reset["segments"]["argument"]["values"], json!([0, 4]));
    assert_eq!(reset["segments"]["that"]["values"], json!([0, 0]));
    assert_eq!(reset["segments"]["static"]["values"], json!([0, 0, 7]));
    assert_eq!(reset["instruction"], "push constant 10");
    // Run to the end: halted, nothing left to explain.
    let mut state = reset;
    for _ in 0..20 {
        state = step(&mut engine, &session);
        if state["status"] == "halted" {
            break;
        }
    }
    assert_eq!(state["status"], "halted", "{state}");
    assert_eq!(state["explain"], "");
    assert!(state["touches"].is_null());
    // Past its last command, the fragment's segments are still shown.
    assert_eq!(state["segments"]["local"]["values"], json!([10]));
    assert_eq!(state["segments"]["static"]["file"], "Frag");
    assert!(host.get(&format!("{DIR}/Frag.out")).is_none());
}

#[test]
fn a_script_with_no_step_or_an_early_error_says_so() {
    let (mut engine, host) = engine();
    host.insert(&format!("{DIR}/Frag.vm"), FRAG_VM);
    host.insert(
        &format!("{DIR}/Only.tst"),
        "load Frag.vm,\nset sp 256,\nset local 300;\n",
    );
    let opened = call(
        &mut engine,
        json!({"op": "test.open", "path": format!("{DIR}/Only.tst"),
               "writeOutput": false, "stopBeforeStep": true}),
    );
    let status = run(&mut engine, &opened["session"]);
    assert_eq!(status["state"], "finished", "{status}");
    assert_eq!(status["outcome"]["kind"], "error");
    let message = status["outcome"]["message"].as_str().unwrap();
    assert!(message.contains("never runs the program"), "{message}");

    host.insert(
        &format!("{DIR}/Missing.tst"),
        "load Nope.vm,\nset sp 256;\nvmstep;\n",
    );
    let opened = call(
        &mut engine,
        json!({"op": "test.open", "path": format!("{DIR}/Missing.tst"),
               "writeOutput": false, "stopBeforeStep": true}),
    );
    let status = run(&mut engine, &opened["session"]);
    assert_eq!(status["state"], "finished", "{status}");
    assert_eq!(status["outcome"]["kind"], "error");
    assert!(
        status["outcome"]["message"]
            .as_str()
            .unwrap()
            .contains("Nope"),
        "{status}"
    );
    let reply = call(
        &mut engine,
        json!({"op": "test.promote", "session": opened["session"]}),
    );
    assert_eq!(
        reply["error"]["message"],
        "the test script has not loaded a VM program yet"
    );

    // Without the option, a script runs on past its setup as before.
    host.insert(&format!("{DIR}/Frag.tst"), FRAG_TST);
    let opened = call(
        &mut engine,
        json!({"op": "test.open", "path": format!("{DIR}/Frag.tst"), "writeOutput": false}),
    );
    let status = run(&mut engine, &opened["session"]);
    assert_eq!(status["outcome"]["kind"], "unchecked", "{status}");
}

#[test]
fn a_function_the_script_enters_directly_finds_its_setup_below() {
    let (mut engine, host) = engine();
    host.insert(
        &format!("{DIR}/Fn.vm"),
        "function Fn.go 2\npush argument 0\npush argument 1\nadd\npop local 1\npush local 1\nreturn\n",
    );
    host.insert(
        &format!("{DIR}/Fn.tst"),
        "load Fn.vm,\noutput-file Fn.out,\noutput-list RAM[0]%D1.6.1;\n\
         set sp 307, set local 307, set argument 300,\n\
         set argument[0] 3, set argument[1] 4, set RAM[302] 9000;\n\
         repeat 7 { vmstep; }\noutput;\n",
    );
    let opened = call(
        &mut engine,
        json!({"op": "test.open", "path": format!("{DIR}/Fn.tst"),
               "writeOutput": false, "stopBeforeStep": true}),
    );
    let status = run(&mut engine, &opened["session"]);
    assert_eq!(status["reason"], "setup", "{status}");
    let promoted = call(
        &mut engine,
        json!({"op": "test.promote", "session": opened["session"]}),
    );
    let session = promoted["session"].clone();
    let state = &promoted["state"];
    assert_eq!(state["entry"], "fragment");
    // Not entered yet: the lengths come from what `Fn.go` uses.
    assert_eq!(state["segments"]["local"]["values"], json!([0, 0]));
    assert_eq!(state["segments"]["argument"]["values"], json!([3, 4]));
    assert_eq!(
        regions(state),
        [region("setup", 256, 51, Value::Null)],
        "{state}"
    );
    assert_eq!(
        state["explain"],
        "function Fn.go 2: start Fn.go with 2 locals set to 0"
    );
    assert_eq!(state["touches"]["writes"], json!([307, 308]));

    let state = step(&mut engine, &session);
    let go = json!("Fn.go");
    assert_eq!(
        regions(&state),
        [
            region("setup", 256, 44, Value::Null),
            region("argument", 300, 2, go.clone()),
            region("setup", 302, 5, Value::Null),
            region("local", 307, 2, go.clone()),
        ]
    );
    assert_eq!(state["globalStack"]["values"][46], 9000);
    let state = step_until(&mut engine, &session, |s| s["instruction"] == "return");
    assert_eq!(
        state["explain"],
        "return: put the return value (7) into argument 0, restore the caller's pointers and jump back"
    );
    assert_eq!(
        regions(&state).last().unwrap(),
        &region("working", 309, 1, go)
    );
    assert_eq!(
        state["touches"]["reads"],
        json!([309, 302, 303, 304, 305, 306])
    );
    assert_eq!(state["touches"]["writes"], json!([300]));
}

#[test]
fn sys_init_entered_with_lcl_still_0_keeps_the_scripts_words_as_setup() {
    let (mut engine, host) = engine();
    host.insert(
        &format!("{DIR}/boot/Sys.vm"),
        "function Sys.init 1\npush constant 4\nlabel END\ngoto END\n",
    );
    host.insert(
        &format!("{DIR}/boot/Sys.tst"),
        "load Sys.vm,\nset sp 261,\nset RAM[256] 1234;\nrepeat 3 { vmstep; }\n",
    );
    let opened = call(
        &mut engine,
        json!({"op": "test.open", "path": format!("{DIR}/boot/Sys.tst"),
               "writeOutput": false, "stopBeforeStep": true}),
    );
    let status = run(&mut engine, &opened["session"]);
    assert_eq!(status["reason"], "setup", "{status}");
    let promoted = call(
        &mut engine,
        json!({"op": "test.promote", "session": opened["session"]}),
    );
    assert_eq!(promoted["state"]["entry"], "sysinit");
    assert_eq!(
        regions(&promoted["state"]),
        [region("setup", 256, 5, Value::Null)]
    );
    let session = promoted["session"].clone();
    step(&mut engine, &session);
    let state = step(&mut engine, &session);
    assert_eq!(
        regions(&state),
        [
            region("setup", 256, 5, Value::Null),
            region("working", 261, 2, json!("Sys.init")),
        ]
    );
    assert_eq!(
        state["globalStack"]["values"],
        json!([1234, 0, 0, 0, 0, 0, 4])
    );
}

// ---------------------------------------------------------------------------
// Call frames
// ---------------------------------------------------------------------------

const MAIN_VM: &str = "\
function Main.main 1
push constant 5
pop local 0
push local 0
push constant 6
push constant 7
call Main.sum 3
pop local 0
push constant 0
return
function Main.sum 2
push argument 0
push argument 1
add
pop local 1
push local 1
push argument 2
add
return
";

#[test]
fn call_frames_cut_the_global_stack_into_labelled_regions() {
    let (mut engine, host) = engine();
    host.insert(&format!("{DIR}/calls/Main.vm"), MAIN_VM);
    let opened = call(
        &mut engine,
        json!({"op": "vm.open", "path": format!("{DIR}/calls/Main.vm")}),
    );
    assert!(opened["error"].is_null(), "{opened}");
    let session = opened["session"].clone();
    let state = call(&mut engine, json!({"op": "vm.state", "session": session}));
    assert_eq!(state["entry"], "builtin");
    assert!(state["setupScript"].is_null());
    assert!(state["touches"].is_null());
    assert_eq!(
        state["explain"],
        "Sys.init (built-in): set up the operating system, then call Main.main"
    );

    let state = step_until(&mut engine, &session, |s| {
        s["instruction"] == "call Main.sum 3"
    });
    assert_eq!(
        state["explain"],
        "call Main.sum 3: save the return address, LCL, ARG, THIS and THAT, set ARG to the 3 arguments, jump to Main.sum"
    );
    assert_eq!(
        state["touches"],
        json!({"reads": [267, 268, 269], "writes": [270, 271, 272, 273, 274],
               "segment": null, "index": null, "kind": "call"})
    );
    let sys = json!("Sys.init (built-in)");
    let main = json!("Main.main");
    let sum = json!("Main.sum");
    assert_eq!(
        regions(&state),
        [
            region("frame", 256, 5, sys.clone()),
            region("frame", 261, 5, main.clone()),
            region("local", 266, 1, main.clone()),
            region("working", 267, 3, main.clone()),
        ]
    );
    // Main.main was called with no arguments and has one local.
    assert_eq!(state["segments"]["argument"]["values"], json!([]));
    assert_eq!(
        state["segments"]["local"],
        json!({"base": 266, "length": 1, "values": [5]})
    );

    let state = step_until(&mut engine, &session, |s| {
        s["instruction"] == "push argument 0"
    });
    assert_eq!(
        regions(&state),
        [
            region("frame", 256, 5, sys.clone()),
            region("frame", 261, 5, main.clone()),
            region("local", 266, 1, main.clone()),
            region("argument", 267, 3, sum.clone()),
            region("frame", 270, 5, sum.clone()),
            region("local", 275, 2, sum.clone()),
        ]
    );
    let frame = &state["globalStack"]["regions"][4];
    assert_eq!(
        frame["labels"],
        json!([
            "return address",
            "saved LCL",
            "saved ARG",
            "saved THIS",
            "saved THAT"
        ])
    );
    assert!(state["globalStack"]["regions"][3].get("labels").is_none());
    assert_eq!(state["globalStack"]["values"][15], 266); // saved LCL
    assert_eq!(
        state["segments"]["argument"],
        json!({"base": 267, "length": 3, "values": [5, 6, 7]})
    );
    assert_eq!(
        state["segments"]["local"],
        json!({"base": 275, "length": 2, "values": [0, 0]})
    );
    assert!(state["segments"]["local"].get("names").is_none());
    // `this` and `that` are 0 and unused: nothing to show.
    assert_eq!(
        state["segments"]["this"],
        json!({"base": 0, "length": 0, "values": []})
    );

    let state = step(&mut engine, &session);
    assert_eq!(
        regions(&state).last().unwrap(),
        &region("working", 277, 1, sum.clone())
    );
    let state = step_until(&mut engine, &session, |s| s["instruction"] == "return");
    assert_eq!(
        state["explain"],
        "return: put the return value (18) into argument 0, restore the caller's pointers and jump back"
    );
    let state = step(&mut engine, &session);
    assert_eq!(state["function"], "Main.main");
    assert_eq!(state["globalStack"]["values"][11], 18);
    assert_eq!(
        regions(&state).last().unwrap(),
        &region("working", 267, 1, main)
    );
}

#[test]
fn a_long_stack_shows_its_newest_words() {
    let (mut engine, host) = engine();
    let mut program = String::new();
    for i in 0..600 {
        program.push_str(&format!("push constant {i}\n"));
    }
    host.insert(&format!("{DIR}/long/Long.vm"), &program);
    let opened = call(
        &mut engine,
        json!({"op": "vm.open", "path": format!("{DIR}/long/Long.vm")}),
    );
    let session = opened["session"].clone();
    let state = call(
        &mut engine,
        json!({"op": "vm.step", "session": session, "count": 600}),
    );
    let stack = &state["globalStack"];
    assert_eq!(stack["sp"], 856);
    assert_eq!(stack["truncated"], true);
    assert_eq!(stack["start"], 344);
    assert_eq!(stack["values"].as_array().unwrap().len(), 512);
    assert_eq!(stack["values"][0], 88);
    assert_eq!(regions(&state), [region("working", 344, 512, Value::Null)]);
}

// ---------------------------------------------------------------------------
// Jack names
// ---------------------------------------------------------------------------

const JACK_MAIN: &str = "\
class Main {
    function void main() {
        var int total, i;
        var Counter c;
        let c = Counter.new();
        let total = c.add(5);
        do Memory.poke(8000, total);
        return;
    }
}
";

const JACK_COUNTER: &str = "\
class Counter {
    field int count;

    constructor Counter new() {
        let count = 1;
        return this;
    }

    method int add(int n) {
        var int sum;
        let sum = count + n;
        let count = sum;
        return sum;
    }
}
";

#[test]
fn jack_programs_name_their_locals_and_arguments() {
    let (mut engine, host) = engine();
    host.insert(&format!("{DIR}/jack/Main.jack"), JACK_MAIN);
    host.insert(&format!("{DIR}/jack/Counter.jack"), JACK_COUNTER);
    let opened = call(
        &mut engine,
        json!({"op": "vm.open", "path": format!("{DIR}/jack/Main.jack")}),
    );
    assert!(opened["error"].is_null(), "{opened}");
    let session = opened["session"].clone();
    let state = step_until(&mut engine, &session, |s| s["function"] == "Main.main");
    assert_eq!(
        state["segments"]["local"]["names"],
        json!(["total", "i", "c"])
    );
    assert_eq!(state["segments"]["argument"]["names"], json!([]));

    let state = step_until(&mut engine, &session, |s| {
        s["function"] == "Counter.add" && s["instruction"] == "push argument 0"
    });
    let segments = &state["segments"];
    assert_eq!(segments["argument"]["names"], json!(["this", "n"]));
    assert_eq!(segments["argument"]["values"][1], 5);
    assert_eq!(segments["local"]["names"], json!(["sum"]));
    // `this` points at the object: its one field, shown as two words at least.
    let object = segments["argument"]["values"][0].clone();
    let state = step_until(&mut engine, &session, |s| {
        s["instruction"] == "pop pointer 0"
    });
    assert_eq!(
        state["explain"],
        format!(
            "pop pointer 0: move the top of the stack ({object}) into THIS (RAM[3]), so `this` starts at {object}"
        )
    );
    let state = step(&mut engine, &session);
    assert_eq!(state["segments"]["this"]["base"], object);
    assert_eq!(state["segments"]["this"]["values"][0], 1);
    assert_eq!(
        state["segments"]["this"]["values"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(state["segments"]["pointer"]["values"][0], object);
}

// ---------------------------------------------------------------------------
// Review fixes
// ---------------------------------------------------------------------------

fn open_vm(engine: &mut Engine, path: &str) -> Value {
    let opened = call(engine, json!({"op": "vm.open", "path": path}));
    assert!(opened["error"].is_null(), "{opened}");
    opened["session"].clone()
}

fn set(engine: &mut Engine, session: &Value, target: &str, value: i64) -> Value {
    let state = call(
        engine,
        json!({"op": "vm.set", "session": session, "target": target, "value": value}),
    );
    assert!(state["error"].is_null(), "{state}");
    state
}

/// Opens a script with `stopBeforeStep`, runs it to its setup and promotes it.
fn promote_setup(engine: &mut Engine, script: &str) -> (Value, Value) {
    let opened = call(
        engine,
        json!({"op": "test.open", "path": script, "writeOutput": false, "stopBeforeStep": true}),
    );
    assert!(opened["error"].is_null(), "{opened}");
    let status = run(engine, &opened["session"]);
    assert_eq!(status["reason"], "setup", "{status}");
    let promoted = call(
        engine,
        json!({"op": "test.promote", "session": opened["session"]}),
    );
    assert!(promoted["error"].is_null(), "{promoted}");
    (promoted["session"].clone(), promoted["state"].clone())
}

#[test]
fn huge_segment_indices_send_64_words_and_the_full_length() {
    let (mut engine, host) = engine();
    host.insert(
        &format!("{DIR}/big/Big.vm"),
        "push local 32767\npush static 300\n",
    );
    let session = open_vm(&mut engine, &format!("{DIR}/big/Big.vm"));
    let state = set(&mut engine, &session, "LCL", 300);
    let local = &state["segments"]["local"];
    assert_eq!(local["length"], 32768);
    assert_eq!(local["base"], 300);
    assert_eq!(local["values"].as_array().unwrap().len(), 64);
    let statics = &state["segments"]["static"];
    assert_eq!(statics["length"], 301);
    assert_eq!(statics["values"].as_array().unwrap().len(), 64);

    // A function with more locals than the stack holds: its frame, made by
    // the call, says how many; `function` will fail, so nothing is touched.
    host.insert(
        &format!("{DIR}/many/Main.vm"),
        "function Main.main 0\ncall Main.f 0\nreturn\nfunction Main.f 30000\npush constant 0\nreturn\n",
    );
    let session = open_vm(&mut engine, &format!("{DIR}/many/Main.vm"));
    let state = step_until(&mut engine, &session, |s| {
        s["instruction"] == "function Main.f 30000"
    });
    let local = &state["segments"]["local"];
    assert_eq!(local["length"], 30000);
    assert_eq!(local["values"].as_array().unwrap().len(), 64);
    assert_eq!(state["callStack"][0]["localCount"], 30000);
    assert_eq!(
        state["callStack"][0]["locals"].as_array().unwrap().len(),
        64
    );
    assert!(state["touches"].is_null());
    let explain = state["explain"].as_str().unwrap();
    assert!(
        explain.starts_with("function Main.f 30000: this command fails")
            && explain.contains("stack overflow"),
        "{explain}"
    );
    // The local region is clipped to the stack shown.
    let last = state["globalStack"]["regions"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()
        .clone();
    assert_eq!(last["kind"], "frame", "{last}");
}

#[test]
fn jack_names_are_capped_like_the_values() {
    let (mut engine, host) = engine();
    let names: Vec<String> = (0..70).map(|i| format!("v{i}")).collect();
    host.insert(
        &format!("{DIR}/names/Main.jack"),
        format!(
            "class Main {{\n    function void main() {{\n        var int {};\n        return;\n    }}\n}}\n",
            names.join(", ")
        ),
    );
    let session = open_vm(&mut engine, &format!("{DIR}/names/Main.jack"));
    let state = step_until(&mut engine, &session, |s| s["function"] == "Main.main");
    let local = &state["segments"]["local"];
    assert_eq!(local["length"], 70);
    assert_eq!(local["values"].as_array().unwrap().len(), 64);
    assert_eq!(local["names"].as_array().unwrap().len(), 64);
    assert_eq!(local["names"][63], "v63");
}

#[test]
fn a_long_setup_loop_keeps_one_write_per_target() {
    let (mut engine, host) = engine();
    host.insert(&format!("{DIR}/loop/Frag.vm"), FRAG_VM);
    // 12,000 `set`s, more than the cap if each were kept; `local[2]`
    // resolves through `local` as it is at that moment.
    host.insert(
        &format!("{DIR}/loop/Loop.tst"),
        "load Frag.vm;\nset sp 256, set local 300;\nrepeat 3000 {\n  set local[2] 5,\n  set local 400,\n  set local[2] 6,\n  set local 300;\n}\nvmstep;\n",
    );
    let (session, state) = promote_setup(&mut engine, &format!("{DIR}/loop/Loop.tst"));
    let check = |state: &Value, engine: &mut Engine| {
        assert_eq!(register(state, "LCL"), 300);
        let ram = call(
            engine,
            json!({"op": "vm.state", "session": session, "ram": [302, 101]}),
        );
        assert_eq!(ram["ram"]["values"][0], 5);
        assert_eq!(ram["ram"]["values"][100], 6);
    };
    check(&state, &mut engine);
    assert_eq!(
        state["setupTrace"],
        json!({"applied": [2, 4, 5, 6, 7], "next": 9})
    );
    let reset = call(&mut engine, json!({"op": "vm.reset", "session": session}));
    assert!(reset["error"].is_null(), "{reset}");
    check(&reset, &mut engine);
    assert_eq!(reset["setupTrace"], state["setupTrace"]);

    // More different targets than the cap: a clear error.
    let mut script = String::from("load Frag.vm;\n");
    for i in 0..10_001 {
        script.push_str(&format!("set RAM[{}] 1;\n", 3000 + i));
    }
    script.push_str("vmstep;\n");
    host.insert(&format!("{DIR}/loop/Many.tst"), &script);
    let opened = call(
        &mut engine,
        json!({"op": "test.open", "path": format!("{DIR}/loop/Many.tst"),
               "writeOutput": false, "stopBeforeStep": true}),
    );
    let status = run(&mut engine, &opened["session"]);
    assert_eq!(status["outcome"]["kind"], "error", "{status}");
    let message = status["outcome"]["message"].as_str().unwrap();
    assert!(
        message.contains("more than 10000 different values"),
        "{message}"
    );
}

#[test]
fn a_stack_pointer_outside_the_stack_shows_no_stack() {
    let (mut engine, host) = engine();
    host.insert(&format!("{DIR}/sp/Sp.vm"), "push constant 1\n");
    let session = open_vm(&mut engine, &format!("{DIR}/sp/Sp.vm"));
    for sp in [30000, 100] {
        let state = call(
            &mut engine,
            json!({"op": "vm.set", "session": session, "target": "RAM", "address": 0, "value": sp}),
        );
        assert!(state["error"].is_null(), "{state}");
        let stack = &state["globalStack"];
        assert_eq!(stack["spInvalid"], true, "{stack}");
        assert_eq!(stack["sp"], sp);
        assert_eq!(stack["start"], 256);
        assert_eq!(stack["values"], json!([]));
        assert_eq!(stack["regions"], json!([]));
    }
    let state = set(&mut engine, &session, "SP", 2048);
    assert_eq!(state["globalStack"]["spInvalid"], false);
    assert_eq!(state["globalStack"]["start"], 2048 - 512);
}

#[test]
fn a_clipped_region_says_which_index_it_starts_at() {
    let (mut engine, host) = engine();
    host.insert(
        &format!("{DIR}/clip/Main.vm"),
        "function Main.main 0\npush constant 1\npush constant 2\npush constant 3\ncall Main.f 3\nreturn\n\
         function Main.f 600\npush constant 9\nreturn\n",
    );
    let session = open_vm(&mut engine, &format!("{DIR}/clip/Main.vm"));
    let state = step_until(&mut engine, &session, |s| {
        s["instruction"] == "push constant 9"
    });
    // Sys.init 256..260, Main.main 261..265, its working 266..268, Main.f's
    // frame 269..273, its 600 locals from 274: SP 874, the newest 512 shown.
    let stack = &state["globalStack"];
    assert_eq!(stack["sp"], 874);
    assert_eq!(stack["start"], 362);
    let regions = stack["regions"].as_array().unwrap();
    assert_eq!(regions.len(), 1, "{regions:?}");
    assert_eq!(
        regions[0],
        json!({"kind": "local", "start": 362, "length": 512, "offset": 88, "function": "Main.f"})
    );
    let state = step(&mut engine, &session);
    let regions = state["globalStack"]["regions"].as_array().unwrap().clone();
    assert_eq!(regions[0]["offset"], 89);
    assert_eq!(regions[1]["kind"], "working");
    assert_eq!(regions[1]["offset"], 0);
}

#[test]
fn a_waiting_built_in_keeps_its_callers_segments_and_its_own_frame() {
    let (mut engine, host) = engine();
    host.insert(
        &format!("{DIR}/key/Main.vm"),
        "function Main.main 2\npush constant 7\npop local 1\ncall Keyboard.readChar 0\npop local 0\npush constant 0\nreturn\n",
    );
    let session = open_vm(&mut engine, &format!("{DIR}/key/Main.vm"));
    step_until(&mut engine, &session, |s| {
        s["instruction"] == "call Keyboard.readChar 0"
    });
    let state = step(&mut engine, &session);
    assert_eq!(state["status"], "waiting", "{state}");
    // LCL is the built-in's; the cards show Main.main's locals.
    assert_eq!(register(&state, "LCL"), 273);
    let segments = &state["segments"];
    assert_eq!(
        segments["local"],
        json!({"base": 266, "length": 2, "values": [0, 7]})
    );
    assert_eq!(
        segments["frame"],
        json!({"function": "Main.main", "builtin": "Keyboard.readChar"})
    );
    assert_eq!(state["callStack"][0]["locals"], json!([0, 7]));
    let builtin = json!("Keyboard.readChar (built-in)");
    assert_eq!(
        regions(&state),
        [
            region("frame", 256, 5, json!("Sys.init (built-in)")),
            region("frame", 261, 5, json!("Main.main")),
            region("local", 266, 2, json!("Main.main")),
            region("frame", 268, 5, builtin),
        ]
    );
    assert!(state["touches"].is_null());
}

#[test]
fn changing_lcl_in_a_call_keeps_its_saved_frame() {
    let (mut engine, host) = engine();
    host.insert(&format!("{DIR}/calls/Main.vm"), MAIN_VM);
    let session = open_vm(&mut engine, &format!("{DIR}/calls/Main.vm"));
    let before = step_until(&mut engine, &session, |s| {
        s["instruction"] == "push argument 0"
    });
    let state = set(&mut engine, &session, "LCL", 0);
    assert_eq!(regions(&state), regions(&before));
    // The card follows the register, as the next `push local` would.
    assert_eq!(state["segments"]["local"]["base"], 0);
}

#[test]
fn commands_that_fail_or_do_nothing_touch_nothing() {
    let (mut engine, host) = engine();
    host.insert(
        &format!("{DIR}/bad/Bad.vm"),
        "push pointer 2\npop pointer 3\npush static 300\n",
    );
    let session = open_vm(&mut engine, &format!("{DIR}/bad/Bad.vm"));
    let state = call(&mut engine, json!({"op": "vm.state", "session": session}));
    assert!(state["touches"].is_null(), "{state}");
    assert_eq!(
        state["explain"],
        "push pointer 2: does nothing — `pointer` has only 0 (THIS) and 1 (THAT), so the VM ignores this command"
    );
    let state = step(&mut engine, &session);
    assert!(state["touches"].is_null());
    assert!(
        state["explain"]
            .as_str()
            .unwrap()
            .starts_with("pop pointer 3: does nothing")
    );
    let state = step(&mut engine, &session);
    assert!(state["touches"].is_null());
    let explain = state["explain"].as_str().unwrap().to_string();
    assert!(
        explain.starts_with("push static 300: this command fails — the VM will stop with: "),
        "{explain}"
    );
    // The same error the VM then raises, naming the address it would use.
    let failed = call(&mut engine, json!({"op": "vm.step", "session": session}));
    let error = failed["error"].as_str().unwrap();
    assert!(error.contains("accessed RAM[316]"), "{error}");
    assert!(explain.ends_with(error), "{explain} / {error}");

    // A `pop` into a segment its pointer puts outside the stack.
    host.insert(
        &format!("{DIR}/bad2/Bad.vm"),
        "push constant 1\npop local 0\n",
    );
    let session = open_vm(&mut engine, &format!("{DIR}/bad2/Bad.vm"));
    let state = step(&mut engine, &session);
    assert!(state["touches"].is_null());
    assert!(
        state["explain"]
            .as_str()
            .unwrap()
            .contains("out of segment space: `local` accessed RAM[0]"),
        "{state}"
    );
}

#[test]
fn touches_say_what_kind_of_write_happens_at_sp() {
    let (mut engine, host) = engine();
    host.insert(&format!("{DIR}/calls/Main.vm"), MAIN_VM);
    let session = open_vm(&mut engine, &format!("{DIR}/calls/Main.vm"));
    let state = step(&mut engine, &session);
    assert_eq!(state["instruction"], "function Main.main 1");
    assert_eq!(state["touches"]["kind"], "function");
    assert_eq!(state["touches"]["writes"], json!([266]));
    let kinds: Vec<(String, Value)> = (0..20)
        .map(|_| {
            let state = step(&mut engine, &session);
            (
                state["instruction"].as_str().unwrap().to_string(),
                state["touches"]["kind"].clone(),
            )
        })
        .collect();
    let kind = |instruction: &str| {
        kinds
            .iter()
            .find(|(i, _)| i == instruction)
            .unwrap_or_else(|| panic!("{instruction} not in {kinds:?}"))
            .1
            .clone()
    };
    assert_eq!(kind("push constant 5"), "push");
    assert_eq!(kind("pop local 0"), "pop");
    assert_eq!(kind("call Main.sum 3"), "call");
    assert_eq!(kind("add"), "arith");
    assert_eq!(kind("return"), "return");
}

#[test]
fn reset_keeps_the_scripts_keyboard_unless_a_key_is_held() {
    let (mut engine, host) = engine();
    host.insert(&format!("{DIR}/kbd/Frag.vm"), FRAG_VM);
    host.insert(
        &format!("{DIR}/kbd/Kbd.tst"),
        "load Frag.vm,\nset sp 256,\nset RAM[24576] 75;\nvmstep;\n",
    );
    let (session, state) = promote_setup(&mut engine, &format!("{DIR}/kbd/Kbd.tst"));
    assert_eq!(state["key"], 75);
    let reset = call(&mut engine, json!({"op": "vm.reset", "session": session}));
    assert_eq!(reset["key"], 75, "no key held: the script's value stays");
    call(
        &mut engine,
        json!({"op": "key", "session": session, "code": 65}),
    );
    let reset = call(&mut engine, json!({"op": "vm.reset", "session": session}));
    assert_eq!(reset["key"], 65, "a held key wins");
    call(
        &mut engine,
        json!({"op": "key", "session": session, "code": 0}),
    );
    let reset = call(&mut engine, json!({"op": "vm.reset", "session": session}));
    assert_eq!(reset["key"], 75);
}

#[test]
fn the_setup_trace_lists_the_sets_that_ran_and_where_it_stopped() {
    let (mut engine, host) = engine();
    let test = open_frag(&mut engine, &host);
    let status = run(&mut engine, &test);
    assert_eq!(status["reason"], "setup");
    let promoted = call(&mut engine, json!({"op": "test.promote", "session": test}));
    let session = promoted["session"].clone();
    let trace = json!({"applied": [5, 6, 7, 8, 9, 10, 11], "next": 13});
    assert_eq!(promoted["state"]["setupTrace"], trace);
    step(&mut engine, &session);
    let reset = call(&mut engine, json!({"op": "vm.reset", "session": session}));
    assert_eq!(reset["setupTrace"], trace);

    // A session opened directly has no setup.
    let session = open_vm(&mut engine, &format!("{DIR}/Frag.vm"));
    let state = call(&mut engine, json!({"op": "vm.state", "session": session}));
    assert!(state["setupTrace"].is_null());
}

#[test]
fn loading_a_rom_is_setup_not_a_step() {
    let (mut engine, host) = engine();
    host.insert(
        &format!("{DIR}/rom/Box.hdl"),
        "CHIP Box {\n    IN a;\n    OUT out;\n    PARTS:\n    ROM32K(address[0]=a, out[0]=out);\n}\n",
    );
    host.insert(&format!("{DIR}/rom/Spare.hack"), "0000000000000001\n");
    host.insert(
        &format!("{DIR}/rom/Box.tst"),
        "load Box.hdl,\nROM32K load Spare.hack,\nset a 0;\neval;\n",
    );
    let opened = call(
        &mut engine,
        json!({"op": "test.open", "path": format!("{DIR}/rom/Box.tst"),
               "writeOutput": false, "stopBeforeStep": true}),
    );
    assert!(opened["error"].is_null(), "{opened}");
    let status = run(&mut engine, &opened["session"]);
    assert_eq!(status["reason"], "setup", "{status}");
    assert_eq!(status["next"]["startLine"], 3, "{status}");
}
