/* Headless checks for the Bssembler editor intelligence core.
 * Run with: node tests/editor-intelligence-test.js
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function main() {
  const core = await import("../src/ide/editor-intelligence-core.js");
  let checks = 0;
  function ok(cond, msg) {
    assert.ok(cond, msg || "assertion failed");
    checks++;
  }
  function eq(actual, expected, msg) {
    assert.deepEqual(actual, expected, msg || "values differ");
    checks++;
  }
  function has(list, predicate, msg) {
    const found = (list || []).find(predicate);
    assert.ok(found, msg || "expected item not found");
    checks++;
    return found;
  }
  function diagWith(diags, code, predicate) {
    return has(diags, d => d.code === code && (!predicate || predicate(d)), `missing diagnostic ${code}`);
  }

  // -------------------------------------------------------------------------
  // 1. Instruction metadata
  // -------------------------------------------------------------------------
  const instructions = core.getInstructionList();
  eq(instructions.length, 116, "metadata includes every reference entry");
  eq(new Set(instructions.map(i => i.name)).size, 116, "instruction names are unique");
  for (const name of Object.keys(core.COMPILER_ARGS)) {
    ok(!!core.getInstruction(name), `metadata covers compiler mnemonic ${name}`);
  }
  ok(!!core.getInstruction("loc"), "LOC directive has metadata");
  eq(core.getInstruction("add").name, "ADD");
  eq(core.getInstruction("rGb").name, "RGB");
  eq(core.getInstruction("no_such_fn"), null);
  const categories = core.getInstructionCategories();
  for (const cat of ["Display and graphics", "Sound", "Arithmetic, logic and math", "ROM access", "Timing and machine control", "Input", "Legacy instructions", "Control flow", "Data movement and stack"]) {
    ok(categories.includes(cat), `category present: ${cat}`);
  }
  const addMeta = core.getInstruction("ADD");
  eq(addMeta.argCount, 3);
  eq(addMeta.signature, "add(a, b, target)");
  eq(addMeta.params.map(p => p.name), ["a", "b", "target"]);
  eq(addMeta.params.map(p => p.type), ["u8", "u8", "u8"]);
  ok(addMeta.description.includes("Adds two bytes"));
  ok(addMeta.opcode === 4);
  eq(core.getInstruction("RGB").params.map(p => p.type), ["u8", "u8", "u8"]);
  eq(core.getInstruction("WAVE").params.map(p => p.name), ["channel", "waveform"]);
  eq(core.getInstruction("SNDC").argCount, 4);
  const patchMeta = core.getInstruction("PATCH");
  eq(patchMeta.opcode, 106);
  eq(patchMeta.category, "Sound");
  eq(patchMeta.params.map(p => p.name), ["channel", "preset"]);
  const ptabMeta = core.getInstruction("PTAB");
  eq(ptabMeta.opcode, 107);
  eq(ptabMeta.category, "Sound");
  eq(ptabMeta.params.map(p => p.type), ["u16"]);
  const smptabMeta = core.getInstruction("SMPTAB");
  eq(smptabMeta.opcode, 112);
  eq(smptabMeta.category, "Sound");
  eq(smptabMeta.argCount, 2);
  eq(smptabMeta.params.map(p => p.name), ["bank", "offset"]);
  eq(smptabMeta.params.map(p => p.type), ["u8", "u16"]);
  eq(smptabMeta.signature, "smptab(bank, offset)");
  eq(smptabMeta.bssembly, "SMPTAB bank offset");
  const smpMeta = core.getInstruction("SMP");
  eq(smpMeta.opcode, 113);
  eq(smpMeta.category, "Sound");
  eq(smpMeta.argCount, 3);
  eq(smpMeta.params.map(p => p.name), ["voice", "sampleId", "volume"]);
  eq(smpMeta.params.map(p => p.type), ["u8", "u8", "u8"]);
  eq(smpMeta.signature, "smp(voice, sampleId, volume)");
  eq(smpMeta.bssembly, "SMP voice sampleId volume");
  const smpstopMeta = core.getInstruction("SMPSTOP");
  eq(smpstopMeta.opcode, 114);
  eq(smpstopMeta.category, "Sound");
  eq(smpstopMeta.argCount, 1);
  eq(smpstopMeta.params.map(p => p.name), ["voice"]);
  eq(smpstopMeta.params.map(p => p.type), ["u8"]);
  eq(smpstopMeta.signature, "smpstop(voice)");
  eq(smpstopMeta.bssembly, "SMPSTOP voice");
  const sampleSrc = core.analyzeSource("smptab(3, 260)\nsmp(0, 1, 255)\nsmpstop(0)\n");
  eq(sampleSrc.diagnostics.filter(d => d.severity === "error"), [], "sample instructions accept forced u16 literal offset");
  const sampleBadArgs = core.analyzeSource("smptab(3)\n");
  ok(sampleBadArgs.diagnostics.some(d => d.code === "wrong-argument-count" && d.line === 1 && /smptab/i.test(d.message)));
  const sampleBadArgsSmp = core.analyzeSource("smp(0, 1)\n");
  ok(sampleBadArgsSmp.diagnostics.some(d => d.code === "wrong-argument-count" && d.line === 1 && /smp/i.test(d.message)));
  const sampleBadArgsStop = core.analyzeSource("smpstop()\n");
  ok(sampleBadArgsStop.diagnostics.some(d => d.code === "wrong-argument-count" && d.line === 1 && /smpstop/i.test(d.message)));
  eq(core.getInstruction("ADD16").params.map(p => p.type), ["u16", "u16", "u16"]);
  eq(core.getInstruction("MUL16"), null);
  const meshdef = core.getInstruction("MESHDEF");
  eq(meshdef.params.map(p => p.type), ["u8", "u16", "u16", "u16", "u16"]);
  eq(meshdef.argCount, 5);
  const scene = core.getInstruction("SCENE");
  eq(scene.params.slice(0, 3).map(p => p.type), ["u16", "u16", "u16"]);
  eq(scene.params.slice(3).map(p => p.type), ["u8", "u8", "u8"]);
  const mesh = core.getInstruction("MESH");
  eq(mesh.argCount, 8);
  eq(mesh.params[1].type, "u16");
  eq(mesh.params[7].type, "u16");
  const txcol = core.getInstruction("TXCOL");
  eq(txcol.argCount, 7);
  eq(txcol.params[5].type, "u16");
  const txt16 = core.getInstruction("TXT16");
  eq(txt16.params.map(p => p.type), ["u8", "u8", "u16", "u16"]);
  const texpoly = core.getInstruction("TEXPOLY");
  eq(texpoly.params.map(p => p.type), ["u8", "u16", "u16", "u8"]);
  const texmesh = core.getInstruction("TEXMESHDEF");
  eq(texmesh.argCount, 8);
  eq(texmesh.params.map(p => p.type), ["u8", "u16", "u16", "u16", "u16", "u16", "u8", "u16"]);
  const billb = core.getInstruction("BILLB");
  eq(billb.opcode, 104);
  eq(billb.argCount, 5);
  eq(billb.params.map(p => p.type), ["u8", "u16", "u16", "u16", "u16"]);
  const fog = core.getInstruction("FOG");
  eq(fog.opcode, 105);
  eq(fog.argCount, 5);
  eq(fog.params.map(p => p.type), ["u8", "u8", "u8", "u16", "u16"]);
  const billbFogSrc = core.analyzeSource("billb(0, 0, 256, 768, 256)\nfog(40, 80, 120, 512, 2048)\n");
  eq(billbFogSrc.diagnostics.filter(d => d.severity === "error"), [], "BILLB/FOG literals use forced u16 operands");
  const coldef = core.getInstruction("COLDEF");
  eq(coldef.opcode, 108);
  eq(coldef.argCount, 5);
  eq(coldef.category, "Display and graphics");
  eq(coldef.params.map(p => p.name), ["slot", "vertexAddress", "vertexCount", "triangleAddress", "triangleCount"]);
  eq(coldef.params.map(p => p.type), ["u8", "u16", "u16", "u16", "u16"]);
  eq(coldef.signature, "coldef(slot, vertexAddress, vertexCount, triangleAddress, triangleCount)");
  eq(coldef.bssembly, "COLDEF slot vertexAddress vertexCount triangleAddress triangleCount");
  const colfloor = core.getInstruction("COLFLOOR");
  eq(colfloor.opcode, 109);
  eq(colfloor.argCount, 9);
  eq(colfloor.category, "Display and graphics");
  eq(colfloor.params.map(p => p.name), ["slot", "x", "y", "z", "outHeight", "outTypeFlags", "outNx", "outNy", "outNz"]);
  eq(colfloor.params.map(p => p.type), ["u8", "u16", "u16", "u16", "u16", "u16", "u16", "u16", "u16"]);
  const colceil = core.getInstruction("COLCEIL");
  eq(colceil.opcode, 110);
  eq(colceil.argCount, 9);
  eq(colceil.category, "Display and graphics");
  eq(colceil.params.map(p => p.name), ["slot", "x", "y", "z", "outHeight", "outTypeFlags", "outNx", "outNy", "outNz"]);
  eq(colceil.params.map(p => p.type), ["u8", "u16", "u16", "u16", "u16", "u16", "u16", "u16", "u16"]);
  const colwall = core.getInstruction("COLWALL");
  eq(colwall.opcode, 111);
  eq(colwall.argCount, 10);
  eq(colwall.category, "Display and graphics");
  eq(colwall.params.map(p => p.name), ["slot", "x", "y", "z", "offsetY", "radius", "outX", "outZ", "outHit", "outTypeFlags"]);
  eq(colwall.params.map(p => p.type), ["u8", "u16", "u16", "u16", "u16", "u16", "u16", "u16", "u16", "u16"]);
  const collisionSrc = core.analyzeSource([
    "var h:u16 = 0u16",
    "var tf:u16 = 0u16",
    "var nx:u16 = 0u16",
    "var ny:u16 = 0u16",
    "var nz:u16 = 0u16",
    "var wx:u16 = 0u16",
    "var wz:u16 = 0u16",
    "var hit:u16 = 0u16",
    "var wf:u16 = 0u16",
    "coldef(0, 100, 3, 200, 1)",
    "colfloor(0, 10, 20, 30, h, tf, nx, ny, nz)",
    "colceil(0, 10, 20, 30, h, tf, nx, ny, nz)",
    "colwall(0, 10, 20, 30, 0, 64, wx, wz, hit, wf)",
  ].join("\n") + "\n");
  eq(collisionSrc.diagnostics.filter(d => d.severity === "error"), [], "collision instructions accept forced u16 literal inputs");
  const ipt16 = core.getInstruction("IPT16");
  eq(ipt16.params.map(p => p.type), ["u16", "u16", "u16"]);
  eq(core.getInstruction("XPT16").argCount, 3);
  eq(core.getInstruction("TIME16").params[0].type, "u16");
  eq(core.getInstruction("FPS16").params[0].type, "u16");
  eq(core.getInstruction("RAMH16").params[0].type, "u16");
  const bmp = core.getInstruction("BMP");
  ok(bmp.variadic);
  eq(bmp.argCount, 2);
  eq(bmp.params.length, 3);
  eq(bmp.params[2].name, "pixelBytes...");
  ok(core.getInstruction("IPT").legacy);
  ok(core.getInstruction("TEX").legacy);
  ok(!core.getInstruction("ADD").legacy);
  eq(core.getInstruction("LOC").opcode, null);
  const jmp = core.getInstruction("JMP");
  eq(jmp.params[0].type, "label");
  eq(core.getInstruction("EQL").params[2].type, "label");
  eq(core.getInstruction("EQL16").params[2].type, "u8");
  const legacyNames = instructions.filter(i => i.legacy).map(i => i.name).sort();
  eq(legacyNames, ["EXE", "GET", "IPT", "PUT", "RET", "STR", "TEX"]);
  for (const entry of instructions) {
    ok(!!entry.description && entry.description.length > 10, `description for ${entry.name}`);
    ok(!!entry.signature && typeof entry.signature === "string", `signature for ${entry.name}`);
    ok(!!entry.category, `category for ${entry.name}`);
    eq(entry.params.length, entry.variadic ? entry.params.length : entry.argCount, `param count for ${entry.name}`);
  }

  // -------------------------------------------------------------------------
  // 2. Compiler error mapping and static analysis
  // -------------------------------------------------------------------------
  const errSrc = "var x = 1\nadd(x, 2)";
  const mapped = core.mapCompilerErrorToLocation(errSrc, "Wrong number of arguments for function add at line 2");
  eq(mapped.line, 2);
  eq(mapped.column, 1);
  eq(mapped.length, 3);

  const spacedSrc = "var x = 0   \n; indented comment\n   \nvar y = 1\nadd(y, 2)\n";
  const mappedSpaced = core.mapCompilerErrorToLocation(spacedSrc, "Wrong number of arguments for function add at line 5");
  eq(mappedSpaced.line, 5, "line remap keeps whitespace-only lines accounted");
  eq(mappedSpaced.column, 1);

  const typeErrSrc = "var bad:u32 = 0\n";
  const mappedType = core.mapCompilerErrorToLocation(typeErrSrc, 'Unknown variable type "u32"');
  eq(mappedType.line, 1);
  eq(mappedType.column, 10);

  const tokenMapped = core.mapCompilerErrorToLocation("var x = (1 + 2\n", "Unexpected end of input, expected )");
  ok(tokenMapped.line >= 1 && tokenMapped.column >= 1);

  const clean = core.analyzeSource("var a = 1\nvar b:u16 = 300u16\nadd(a, 2, a)\nout16(b)\next()\n");
  eq(clean.diagnostics.length, 0, "clean program has no diagnostics");
  eq(clean.symbols.variables.map(v => [v.name, v.type]), [["a", "u8"], ["b", "u16"]]);
  ok(clean.parseOk);

  const overflow = core.analyzeSource("var x = 300\nvar y:u16 = 70000u16\n");
  eq(diagWith(overflow.diagnostics, "overflow-literal", d => d.line === 1).column, 9);
  ok(overflow.diagnostics.some(d => d.code === "overflow-literal" && d.line === 2 && /u16/.test(d.message)));
  eq(overflow.diagnostics.filter(d => d.code === "overflow-literal").length, 2);

  const suffix = core.analyzeSource("var x = 5u16\nvar y:u16 = 1u8\n");
  eq(suffix.diagnostics.filter(d => d.code === "suffix-mismatch").length, 2);
  ok(suffix.diagnostics.some(d => d.code === "suffix-mismatch" && d.line === 1));
  ok(suffix.diagnostics.some(d => d.code === "suffix-mismatch" && d.line === 2));

  const badSuffix = core.analyzeSource("var x = 5u32\n");
  ok(badSuffix.diagnostics.some(d => d.code === "unknown-suffix" && d.severity === "error"));
  const badType = core.analyzeSource("var x:u32 = 1\n");
  ok(badType.diagnostics.some(d => d.code === "unknown-type" && d.severity === "error" && d.line === 1));

  const dup = core.analyzeSource("var count = 0\nvar count = 1\n");
  const dupDiag = diagWith(dup.diagnostics, "duplicate-declaration", d => d.line === 2);
  eq(dupDiag.severity, "warning");
  ok(dupDiag.message.includes("line 1"));

  const unknownFn = core.analyzeSource("var x = 1\nfrobnicate(x)\n");
  eq(diagWith(unknownFn.diagnostics, "unknown-function").line, 2);
  eq(diagWith(unknownFn.diagnostics, "unknown-function").column, 1);
  const undeclared = core.analyzeSource("foo = 1\nbar + 2\n");
  ok(undeclared.diagnostics.some(d => d.code === "undeclared-variable" && /foo/.test(d.message)));
  ok(undeclared.diagnostics.some(d => d.code === "undeclared-variable" && /bar/.test(d.message)));

  const wrongArgs = core.analyzeSource("var x = 1\nclr()\next(1)\n");
  ok(wrongArgs.diagnostics.some(d => d.code === "wrong-argument-count" && d.line === 2 && /CLR/.test(d.message)));
  ok(wrongArgs.diagnostics.some(d => d.code === "wrong-argument-count" && d.line === 3 && /EXT/.test(d.message)));
  const compilerWrongArgs = core.analyzeSource("var x = 1\nadd(x, 2)\n");
  ok(compilerWrongArgs.diagnostics.some(d => d.code === "wrong-argument-count" && d.severity === "error" && d.line === 2));

  const typeMismatch = core.analyzeSource("var a = 1\nvar b:u16 = 2u16\nadd(a, b, a)\nadd16(a, b, b)\n");
  ok(typeMismatch.diagnostics.some(d => d.code === "type-mismatch" && d.line === 3 && /u16 variable 'b'/.test(d.message)));
  ok(typeMismatch.diagnostics.some(d => d.code === "type-mismatch" && d.line === 4 && /u8 variable 'a'/.test(d.message)));
  const assignMismatch = core.analyzeSource("var a = 1\nvar b:u16 = 2u16\na = b\nb = a\n");
  ok(assignMismatch.diagnostics.some(d => d.code === "type-mismatch" && d.line === 3));
  ok(assignMismatch.diagnostics.some(d => d.code === "type-mismatch" && d.line === 4));
  const binaryToU16 = core.analyzeSource("var a:u16 = 1u16\nvar b:u16 = 2u16\nvar c:u16 = 0u16\nc = a + b\n");
  ok(binaryToU16.diagnostics.some(d => d.code === "binary-expr-u16" && d.line === 4));
  const compoundU16 = core.analyzeSource("var a:u16 = 1u16\na += 1\n");
  ok(compoundU16.diagnostics.some(d => d.code === "compound-u16"));

  const u16SuffixWarn = core.analyzeSource("var a = 1\nvar b:u16 = 2u16\nadd16(a, b, b)\nput16(a, 3200)\n");
  ok(u16SuffixWarn.diagnostics.some(d => d.code === "u16-suffix" && d.message.includes("PUT16")));

  const labels = core.analyzeSource("loc:start\njmp(to:start)\njmp(to:missing)\nloc:start\n");
  ok(labels.diagnostics.some(d => d.code === "undefined-label" && d.line === 3 && /missing/.test(d.message)));
  ok(labels.diagnostics.some(d => d.code === "duplicate-label" && d.line === 4));

  const commentOnly = core.analyzeSource("; var x = 300\nvar y = 1 ; duplicate x = 999\n");
  eq(commentOnly.diagnostics.length, 0, "comments do not produce diagnostics");
  const stringLiteral = core.analyzeSource("var s = 1\n");
  eq(stringLiteral.diagnostics.length, 0);

  const exampleDir = path.join(__dirname, "..", "examples");
  const exampleFiles = fs.readdirSync(exampleDir).filter(f => f.endsWith(".bs"));
  ok(exampleFiles.length >= 10, "examples directory has Bscript fixtures");
  for (const file of exampleFiles) {
    const source = fs.readFileSync(path.join(exampleDir, file), "utf8");
    const analysed = core.analyzeSource(source);
    const errors = analysed.diagnostics.filter(d => d.severity === "error");
    eq(errors, [], `${file} has no hard analyzer errors`);
    const estimated = core.estimateResourceUsage(source);
    ok(estimated.ok, `${file} resource estimate succeeds`);
    ok(estimated.registers.used <= 256 && estimated.registers.used > 0, `${file} register count sane`);
    ok(estimated.code.bytes > 0, `${file} code size positive`);
  }

  // -------------------------------------------------------------------------
  // 3. Register / code-size estimation
  // -------------------------------------------------------------------------
  const emptyEstimate = core.estimateResourceUsage("");
  ok(emptyEstimate.ok);
  eq(emptyEstimate.registers.used, 0);
  eq(emptyEstimate.registers.free, 256);
  eq(emptyEstimate.code.bytes, 0);

  const sample = "var a = 1\nvar b = a + 2\nvar c:u16 = 500u16\nadd(a, 2, b)\nout(c)\next()\n";
  const est = core.estimateResourceUsage(sample);
  ok(est.ok);
  ok(est.registers.used > 0 && est.registers.free === 256 - est.registers.used);
  eq(est.registers.variables.u8, 2);
  eq(est.registers.variables.u16, 1);
  eq(est.registers.variables.slots, 4, "u16 variables occupy a register pair");
  ok(est.registers.temporaries >= 1, "binary expression uses a temp slot");
  ok(est.registers.constants.slots >= 1);
  ok(est.code.bytes > 0);
  ok(est.code.constBytes > 0);
  ok(est.code.programBytes > 0);
  eq(est.code.bytes, est.code.estimatedBytes);
  eq(est.code.defaultRamBytes, 4096);
  eq(est.code.percent, Math.round((est.code.bytes / 4096) * 1000) / 10);

  const estAgain = core.estimateResourceUsage(sample);
  eq(estAgain.registers, est.registers, "estimation is deterministic and stateless");
  eq(estAgain.code.bytes, est.code.bytes);

  const ramSrc = "ramh16(256)\nvar x = 1\nout(x)\next()\n";
  const ramEst = core.estimateResourceUsage(ramSrc);
  ok(ramEst.ok);
  eq(ramEst.configuredRamBytes, 8192);
  eq(ramEst.code.ramBytes, 8192);
  eq(ramEst.code.defaultRamBytes, 4096);
  eq(ramEst.code.ramRows, 256);

  const heavyVars = [];
  for (let i = 0; i < 200; i++) heavyVars.push(`var v${i} = ${i}`);
  heavyVars.push("ext()");
  const heavyReg = core.estimateResourceUsage(heavyVars.join("\n"));
  ok(heavyReg.ok);
  eq(heavyReg.registers.used, 200);
  eq(heavyReg.registers.free, 56);
  eq(heavyReg.registerState, "warn");
  ok(heavyReg.warnings.some(w => w.code === "registers-high"));

  const criticalVars = [];
  for (let i = 0; i < 240; i++) criticalVars.push(`var w${i} = ${i}`);
  criticalVars.push("ext()");
  const criticalEst = core.estimateResourceUsage(criticalVars.join("\n"));
  ok(criticalEst.ok);
  ok(criticalEst.registers.used >= 240);
  eq(criticalEst.registerState, "danger");
  ok(criticalEst.warnings.some(w => w.code === "registers-critical"));

  const bigOut = [];
  for (let i = 0; i < 2200; i++) bigOut.push("out(7)");
  bigOut.push("ext()");
  const bigEst = core.estimateResourceUsage(bigOut.join("\n"));
  ok(bigEst.ok);
  ok(bigEst.code.bytes > 4096, "large source exceeds default 4KB");
  ok(bigEst.warnings.some(w => w.code === "code-over-budget"));

  const bigRamOut = [];
  for (let i = 0; i < 2200; i++) bigRamOut.push("out(7)");
  bigRamOut.push("ext()");
  const bigRamEst = core.estimateResourceUsage("ramh16(256)\n" + bigRamOut.join("\n"));
  ok(bigRamEst.ok);
  ok(!bigRamEst.warnings.some(w => w.code === "code-over-budget"), "expanded RAM avoids over-budget error");
  ok(bigRamEst.warnings.some(w => w.code === "code-over-default"), "still warns above default 4KB");

  const failEst = core.estimateResourceUsage("var x = \n");
  ok(!failEst.ok);
  ok(failEst.line >= 1);
  ok(failEst.error && failEst.error.length > 0);

  // Assembly byte counter (steady-state assembler rules)
  eq(core.countAssemblyBytes("EXT"), 1);
  eq(core.countAssemblyBytes("SET 0 5"), 3);
  eq(core.countAssemblyBytes("SET16 1 1024u16"), 4);
  eq(core.countAssemblyBytes("LOC:loop"), 0);
  eq(core.countAssemblyBytes("JMP TO:loop"), 3);
  eq(core.countAssemblyBytes("255"), 1);
  eq(core.countAssemblyBytes("256"), 2, "numeric literals expand to multiple bytes");
  eq(core.countAssemblyBytes("SET 0 256"), 4);
  eq(core.countAssemblyBytes("; comment\nEXT"), 1);
  const compiledSample = "var a = 1\nvar b = 0\nadd(a, 2, b)\nout(b)\next()\n";
  const sampleEst = core.estimateResourceUsage(compiledSample);
  eq(sampleEst.code.bytes, sampleEst.code.estimatedBytes);
  eq(sampleEst.code.bytes, core.countAssemblyBytes(sampleEst.assembly));

  const compiledSummary = core.summarizeCompilation({
    source: compiledSample,
    assembly: sampleEst.assembly,
    generator: null,
  });
  ok(compiledSummary.ok);
  eq(compiledSummary.code.bytes, sampleEst.code.bytes);

  // -------------------------------------------------------------------------
  // 4. Formatter and cleanup
  // -------------------------------------------------------------------------
  const messy = "var   x=1+2*3\n\n\n   add( x ,2 , y ) ; keep + = ; comment\nvar s = \"a ; b + c = d\"\nloc:l\njmp( to:l )\n";
  const formatted = core.formatBscript(messy);
  eq(formatted, 'var x = 1 + 2 * 3\n\nadd(x, 2, y)  ; keep + = ; comment\nvar s = "a ; b + c = d"\nloc:l\njmp(to:l)');
  eq(core.formatBscript(formatted), formatted, "formatter is idempotent");
  ok(formatted.includes('"a ; b + c = d"'), "string literals preserved exactly");
  ok(formatted.includes("; keep + = ; comment"), "comments preserved exactly");
  ok(!/[ \t]+$/.test(formatted), "trailing whitespace removed");
  ok(!/\n\n\n/.test(formatted), "multiple blank lines collapse");

  const multiline = "add(\n1,2,\nadd(3,4,5)\n)\n";
  eq(core.formatBscript(multiline), "add(\n  1, 2,\n  add(3, 4, 5)\n)");
  eq(core.formatBscript("var x = -5\nvar y = (-4)\n"), "var x = -5\nvar y = (-4)");
  eq(core.formatBscript("var x = 1\r\nvar y = 2\r\n"), "var x = 1\nvar y = 2");
  eq(core.formatBscript(""), "");
  eq(core.formatBscript("   \n\n"), "");
  eq(core.formatBscript("; only a comment"), "; only a comment");

  const dirty = "  var x = 1   \n\n\n\nvar y = 2\t\n; note   \n";
  const cleaned = core.cleanupBscript(dirty);
  eq(cleaned, "  var x = 1\n\nvar y = 2\n; note");
  eq(core.cleanupBscript(cleaned), cleaned, "cleanup is idempotent");
  ok(core.cleanupBscript('var s = "  keep  spaces  "\n').includes('"  keep  spaces  "'));
  eq(core.cleanupBscript("a\r\nb\r\n"), "a\nb");

  // -------------------------------------------------------------------------
  // 5. Symbols and go-to-definition / inline help
  // -------------------------------------------------------------------------
  const defSource = "var count = 0\nvar total:u16 = 1u16\nloc:loop\ncount = count + 1\njmp(to:loop)\nmissing = 1\n";
  const symbols = core.collectSymbols(defSource);
  eq(symbols.variables.map(v => [v.name, v.type]), [["count", "u8"], ["total", "u16"]]);
  ok(symbols.variablesByName.get("count").occurrences.length >= 2);
  ok(symbols.labelsByLower.has("loop"));
  ok(symbols.labelRefs.some(r => r.name === "loop"));

  const refOffset = defSource.indexOf("count + 1");
  const defCount = core.getGoToDefinition(defSource, refOffset);
  ok(defCount.found);
  eq(defCount.kind, "variable");
  eq(defCount.line, 1);
  eq(defCount.column, 5);
  eq(defSource.slice(defCount.nameStart, defCount.nameEnd), "count");
  const defTotal = core.getGoToDefinition(defSource, defSource.indexOf("total:u16"));
  ok(defTotal.found);
  eq(defTotal.kind, "variable");
  eq(defTotal.type, "u16");
  const defLabelRef = core.getGoToDefinition(defSource, defSource.indexOf("to:loop") + 4);
  ok(defLabelRef.found);
  eq(defLabelRef.kind, "label");
  eq(defLabelRef.line, 3);
  eq(defSource.slice(defLabelRef.nameStart, defLabelRef.nameEnd), "loop");
  const defLabelDef = core.getGoToDefinition(defSource, defSource.indexOf("loc:loop") + 4);
  ok(defLabelDef.found);
  eq(defLabelDef.line, 3);
  const defMissing = core.getGoToDefinition(defSource, defSource.indexOf("missing"));
  ok(!defMissing.found);
  ok(/No definition found/.test(defMissing.message));
  const defFunction = core.getGoToDefinition("var x = 1\nadd(x, 2, x)\n", 11);
  ok(!defFunction.found);
  eq(defFunction.kind, "function");
  ok(defFunction.instruction && defFunction.instruction.name === "ADD");
  const defNothing = core.getGoToDefinition(defSource, 0);
  ok(!defNothing.found);
  const defUndefinedLabel = core.getGoToDefinition("jmp(to:ghost)\n", 8);
  ok(!defUndefinedLabel.found);
  ok(defUndefinedLabel.kind === "label");

  const helpAdd = core.getInlineHelp("var x = 1\nadd(x, 2, x)\n", 11);
  eq(helpAdd.kind, "function");
  eq(helpAdd.instruction.name, "ADD");
  const helpVar = core.getInlineHelp(defSource, refOffset);
  eq(helpVar.kind, "variable");
  eq(helpVar.type, "u8");
  const helpLabel = core.getInlineHelp(defSource, defSource.indexOf("to:loop") + 4);
  eq(helpLabel.kind, "label");
  ok(helpLabel.defined);
  const helpType = core.getInlineHelp("var n:u16 = 1u16\n", 7);
  eq(helpType.kind, "type");
  ok(helpType.description.includes("16-bit"));
  const helpUnknown = core.getInlineHelp(defSource, defSource.indexOf("missing"));
  eq(helpUnknown.kind, "identifier");

  // -------------------------------------------------------------------------
  // 6. Context, autocomplete, signature help
  // -------------------------------------------------------------------------
  const acSource = "var count = 0\nvar total:u16 = 1u16\nad\n";
  const acOffset = acSource.indexOf("ad") + 2;
  const acCtx = core.getCompletionContext(acSource, acOffset);
  eq(acCtx.kind, "identifier");
  eq(acCtx.prefix, "ad");
  eq(acCtx.start, acSource.indexOf("ad"));
  eq(acCtx.replaceStart, acSource.indexOf("ad"));
  eq(acCtx.replaceEnd, acOffset);
  const addCompletions = core.getCompletions(acSource, acOffset);
  ok(addCompletions.length >= 2);
  eq(addCompletions[0].label, "add");
  eq(addCompletions[0].kind, "function");
  eq(addCompletions[0].signature, "add(a, b, target)");
  ok(addCompletions[0].description.includes("Adds two bytes"));
  eq(addCompletions[0].insertText, "add()");
  eq(addCompletions[0].cursorOffset, 4);
  ok(addCompletions.some(i => i.label === "add16"));
  ok(!addCompletions.some(i => i.label === "addf")); // nonexistent sanity
  const varComp = core.getCompletions(acSource, acSource.indexOf("1u16"));
  ok(Array.isArray(varComp));
  const countComp = core.getCompletions("var counter = 0\ncou\n", 19);
  ok(countComp.some(i => i.label === "counter" && i.kind === "variable"));
  ok(!countComp.some(i => i.kind === "function"));

  const allComp = core.getCompletions("var count = 0\n", 14);
  eq(allComp[0].kind, "function");
  ok(allComp.some(i => i.label === "rgb" && i.signature === "rgb(red, green, blue)"));
  ok(allComp.some(i => i.label === "texpoly"));
  ok(allComp.some(i => i.label === "loc" && i.insertText === "loc:"));
  ok(allComp.some(i => i.label === "var" && i.kind === "keyword"));
  ok(allComp.some(i => i.label === "count" && i.kind === "variable"));
  for (const inst of instructions) {
    if (inst.name === "LOC") {
      ok(allComp.some(i => i.label === "loc"), "completion for LOC");
    } else {
      ok(allComp.some(i => i.label === inst.name.toLowerCase()), `completion for ${inst.name}`);
    }
  }

  const labelCtxSource = "loc:start\njmp(to:)\n";
  const labelOffset = labelCtxSource.indexOf("to:") + 3;
  const labelCtx = core.getCompletionContext(labelCtxSource, labelOffset);
  eq(labelCtx.kind, "label");
  const labelComp = core.getCompletions(labelCtxSource, labelOffset);
  ok(labelComp.some(i => i.label === "start" && i.kind === "label"));
  ok(!labelComp.some(i => i.kind === "function"));

  const commentCtx = core.getCompletionContext("; add", 5);
  eq(commentCtx.kind, "none");
  eq(core.getCompletions("; add", 5), []);
  eq(core.getCompletions('"add"', 4), []);

  const sigSource = "var a = 1\nvar b = 2\nadd(a, b, a)\n";
  const sigPos = sigSource.indexOf("add(");
  const sig0 = core.getSignatureHelp(sigSource, sigPos + 4);
  ok(!!sig0);
  eq(sig0.functionName, "add");
  eq(sig0.name, "ADD");
  eq(sig0.activeParam, 0);
  eq(sig0.paramLabel, "a");
  eq(sig0.signature, "add(a, b, target)");
  const sig1 = core.getSignatureHelp(sigSource, sigPos + "add(a, ".length);
  eq(sig1.activeParam, 1);
  eq(sig1.paramLabel, "b");
  const sig2 = core.getSignatureHelp(sigSource, sigSource.indexOf("a)\n") + 1);
  ok(sig2 && sig2.activeParam === 2);
  eq(sig2.paramLabel, "target");
  const sigClosed = core.getSignatureHelp(sigSource, sigSource.length);
  eq(sigClosed, null);
  const nestedSigSource = "var a = 1\nadd((a + 1), a, a)\n";
  const nestedSig = core.getSignatureHelp(nestedSigSource, nestedSigSource.indexOf("a, a") + 1);
  ok(nestedSig);
  eq(nestedSig.functionName, "add");
  eq(nestedSig.activeParam, 1, "grouping parentheses do not confuse argument counting");
  const nestedCallSource = "var a = 1\nadd(rgb(1, 2, 3), a, a)\n";
  const nestedCallSig = core.getSignatureHelp(nestedCallSource, nestedCallSource.indexOf("3), a") + 4);
  ok(nestedCallSig);
  eq(nestedCallSig.functionName, "add");
  eq(nestedCallSig.activeParam, 1, "nested call commas are ignored for outer signature");
  const innerCallSig = core.getSignatureHelp(nestedCallSource, nestedCallSource.indexOf("2, 3") + 1);
  ok(innerCallSig);
  eq(innerCallSig.functionName, "rgb");
  eq(innerCallSig.activeParam, 1);
  const bmpSigSource = "bmp(1, 8, 0, 1, 2, 3)\n";
  const bmpSig = core.getSignatureHelp(bmpSigSource, bmpSigSource.length - 2);
  ok(bmpSig);
  eq(bmpSig.functionName, "bmp");
  ok(bmpSig.activeParam >= 5);
  ok(bmpSig.paramLabel && bmpSig.paramLabel.endsWith("..."));
  const unknownSig = core.getSignatureHelp("mystery(1, 2)\n", 12);
  ok(unknownSig);
  eq(unknownSig.instruction, null);
  eq(core.getSignatureHelp("; add(a, ", 8), null);
  eq(core.getSignatureHelp('"add(a, "', 8), null);

  // -------------------------------------------------------------------------
  // Summary
  // -------------------------------------------------------------------------
  console.log(`editor-intelligence tests passed: ${checks} checks`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
