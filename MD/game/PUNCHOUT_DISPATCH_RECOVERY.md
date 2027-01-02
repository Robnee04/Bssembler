# Punch-Out!! NES Rev 1 — Computed-Dispatch (`$AED4`) Static Recovery

Status: **Stage 2 static recovery complete (2027-01-02)**. This note
documents the `$AED4` computed-dispatch calling convention, the inline pointer
tables, and a dispatch-aware recursive disassembly that recovers previously
unvisited fixed code (`$B300-$B3FF`, `$C600-$C7FF`, fixed `$F400-$F53B` audio
helpers) and switchable-bank entry points (banks 6, 7, 8, 9, 10, 11; bank 12
verified data-only). It is a companion to `MD/game/PUNCHOUT_DATA_FORMAT.md`
(sections 1.2, 5.2, 6.2, 6.3, 7.3, 10, 11) and does not modify the frozen
extraction manifest or existing disassembly files.

Generated artifacts (git-ignored):

- `punchout-assets/analysis/dispatch/report.json` — machine-readable report
  (call sites, decoded tables/targets, before/after coverage, banks, entry
  verification, unknowns).
- `punchout-assets/analysis/dispatch/fixed-bank-recovered.asm` — recovered
  fixed-window `$A000-$FFFF` listing with inline table data annotated.
- `punchout-assets/analysis/dispatch/bank-06-recovered.asm` through
  `bank-15-recovered.asm` — per-bank recovered/verified listings (bank 12 is
  header-only data-only note; fixed banks 13-15 are slices of the fixed
  recovery).

Tooling and test:

- `tools/punchout/dispatch-recovery.mjs` — library + CLI (Node built-ins only).
- `tests/punchout-dispatch-recovery-test.mjs` — standalone ESM test
  (`punchout-dispatch-recovery: 206 checks passed, 0 failed`).

ROM identity used for all checks (unchanged frozen Rev 1 ROM):

- Size `262160` bytes; SHA-256 `e1e7ea03309e370240e90ad80815b484e1c537107d8620e2479f8169cf237c8f`; PRG SHA-256 `f6df2e41658aaac6aa2564844d96a04616fd8640a5231f2535633b6024c47295`.
- Vectors: NMI `$A008`, RESET `$A000`, IRQ/BRK `$A000`.

---

## 1. Method

1. **Dispatcher signature search (whole PRG).** The 29-byte, position-independent
   routine body is searched verbatim across all 16 PRG banks. It occurs
   **three times**:

   | Copy | Bank | CPU address | Call sites found |
   | --- | ---: | --- | ---: |
   | Bank-local copy | 11 | `$860F` | 3 (`$8335`, `$83AF`, `$84ED`) |
   | Bank-local copy | 7 | `$9134` | 1 (`$8ABF`) |
   | Fixed-window copy | 13 (fixed) | `$AED4` | 6 (`$B1B8`, `$B23D`, `$B53C`, `$C55F`, `$C671`, `$C721`) |

   All three copies are byte-identical and use the same zero-page pointer
   `$EE/$EF` and RAM byte `$04C9`.

2. **Call-site / inline-table recognizer.** In each CPU window (fixed
   `$A000-$FFFF`; each switchable bank `$8000-$9FFF`), every occurrence of
   `20 <dispatcherLo> <dispatcherHi>` (`JSR` to a recognized copy) is treated
   as a dispatch site. Entry bytes are read starting at `JSR address + 3` as
   little-endian 16-bit absolute addresses:
   - values within the current window are entries;
   - `$0000` is recorded as an interior null/unused hole;
   - scanning stops at the first word outside the current window (reported as
     the stop word);
   - trailing null words are not structural table bytes.
   Entries and table byte ranges are recorded, and the table byte ranges are
   marked as excluded **data**, never decoded as instructions.

3. **Dispatch-aware recursive traversal.** For each region (fixed window plus
   each switchable bank):
   - Traversal starts from reset/NMI vectors, JMP dispatch-table targets
     (all 31 bank-7 slots and 4 bank-11 slots), bank-local inline-table
     targets, and cross-bank direct targets discovered by closure.
   - At `JSR <dispatcher>`, the dispatcher routine itself is decoded, but
     **flow does not fall through** into the inline table; execution resumes
     only at decoded table targets.
   - When code calls a JMP stub-table slot directly (e.g. bank-7 code
     `JSR $802A` or `JSR $8051`), the stub is resolved through its final
     target; the stub table bytes remain data.
   - Known indexed data embedded in code (`$B393-$B3A2`, indexed by
     `LDA $B393,Y` and `LDA $B39E,Y`) is excluded as data.

4. **Cross-bank closure and OOW resolution.** Fixed-window direct references
   (`JSR`/`JMP` into `$8000-$9FFF`) are resolved by a reverse-CFG walk over
   recovered fixed instructions to find the explicit preceding bank-selector
   call (`$AA38/$AA3C/$AA40/$AA44/$AA50/$AA54/$AA58/$AA5C/$AA60/$AA64`).
   Resolved targets are mapped through the destination bank's JMP stub table
   when applicable. Switchable-bank direct calls back into fixed `$A000-$FFFF`
   are added as fixed entries until closure (this recovers the fixed `$F4xx`
   audio helper routines called from bank 8). Dynamic selectors `$AA48`
   (`$02`) and `$AA6A` are deliberately treated as non-resolving.

5. **Verification.** Every recovered instruction is decoded from the frozen ROM
   with `tools/punchout/disasm6502.mjs`; recovered instructions are checked for
   sortedness, no overlap, no conflict with data ranges, and no `.byte`/unknown
   output. Baseline metrics are reproduced by running the existing
   `disassembleRecursive` over fixed `$A000-$FFFF` with entries
   `[$A000,$A008]` and `jsrDepth 8`, which is byte/metric-identical to the
   existing `punchout-assets/disasm/fixed-bank.json`.

---

## 2. `$AED4` calling convention and inline-table format

### 2.1 Disassembly of the dispatcher (`$AED4-$AEF0`)

All three copies contain the same 29 bytes:

```text
AED4  8C C9 04   STY $04C9        ; save caller Y
AED7  0A         ASL A            ; A = table index -> scaled by 2
AED8  A8         TAY              ; Y = 2*A
AED9  68         PLA
AEDA  85 EE      STA $EE          ; low byte of JSR return address
AEDC  68         PLA
AEDD  85 EF      STA $EF          ; high byte of JSR return address
AEDF  C8         INY
AEE0  B1 EE      LDA ($EE),Y      ; table byte at return+1+2*A = jsr+3+2*A (low)
AEE2  48         PHA
AEE3  C8         INY
AEE4  B1 EE      LDA ($EE),Y      ; jsr+3+2*A+1 (high)
AEE6  85 EF      STA $EF
AEE8  68         PLA
AEE9  85 EE      STA $EE
AEEB  AC C9 04   LDY $04C9        ; restore caller Y
AEEE  6C EE 00   JMP ($00EE)      ; tail-dispatch to resolved address
```

Raw signature bytes (29):
`8C C9 04 0A A8 68 85 EE 68 85 EF C8 B1 EE 48 C8 B1 EE 85 EF 68 85 EE AC C9 04 6C EE 00`.

### 2.2 Calling convention (VERIFIED from instructions and ROM bytes)

- **Site syntax:** `20 D4 AE` (`JSR $AED4`; or `20 34 91` for bank-7
  `$9134`; or `20 0F 86` for bank-11 `$860F`).
- **Stack/tail-call semantics:** `JSR` pushes the address of the last byte of
  the JSR instruction (`jsrAddress + 2`). `$AED4` pops both bytes into
  `$EE/$EF`. Therefore `$EE/$EF = jsrAddress + 2` on entry to the pointer
  read, and **the table base is `jsrAddress + 3`** (immediately after the
  3-byte `JSR`).
- **Indexing:** `A` is the table index (`0..N-1`). `ASL A; TAY; INY` gives
  `Y = 2*A + 1`; `LDA ($EE),Y` reads `(jsrAddress+2)+(2*A+1) =
  tableBase + 2*A` (low byte), then `INY` reads `tableBase + 2*A + 1`
  (high byte). The entry is a **little-endian 16-bit absolute CPU address**.
- **What is preserved:** `Y` is saved/restored through RAM byte `$04C9`;
  `X` is untouched; `A` remains the original index on entry to the dispatched
  target. The dispatcher has no
  `RTS`: it ends in `JMP ($00EE)`. Because the JSR return address was popped,
  the target's `RTS` returns to the caller of the routine that contained the
  `JSR <dispatcher>` — i.e. this is a **computed tail dispatch**, not a normal
  call that would resume after the table.
- **Table encoding:** contiguous `N` little-endian 16-bit absolute addresses
  in the current window. `$0000` entries are interior holes (unused slots) and
  are not treated as targets. The table ends at the first word outside the
  window; in most tables entry 0 points to the code immediately after the
  table (`entry0EqualsEnd`), but `$C55F` does not: its table ends at `$C582`
  while entry 0 is `$C58D` (a shared tail entry after `$C582` code).
- **Index domains observed at call sites:** nibble extraction uses `AND #$0F`
  and/or a `LSR A` x4 helper (`$BF99` in the fixed window, `$9158` in bank 7)
  or inline `LSR A` x4 (bank 11 `$8335` context); indices are 0-15, so tables
  have at most 16 entries, often fewer valid slots or null holes.

### 2.3 Actual ROM byte-layout examples

```text
$B1B8  JSR $AED4  ->  20 D4 AE
$B1BB  table (3 entries, 6 bytes):
       C1 B1   CE B1   DF B1
       $B1C1   $B1CE   $B1DF
       tableEnd = $B1C1 = entry0 (code resumes at target 0)

$C55F  JSR $AED4  ->  20 D4 AE
$C562  table (16 entries, 32 bytes; entry0=$C58D != tableEnd=$C582):
       8D C5  9B C5  B3 C5  B7 C5  C8 C5  CE C5  D4 C5  E6 C5
       F9 C5  00 C6  1E C6  70 C6  70 C6  70 C6  70 C6  20 C7
       ($C58D $C59B $C5B3 $C5B7 $C5C8 $C5CE $C5D4 $C5E6
        $C5F9 $C600 $C61E $C670 $C670 $C670 $C670 $C720)
       Then code at $C582 (LDY $93 ...) and shared entry target 0 $C58D.

$C671  JSR $AED4  ->  20 D4 AE
$C674  table (13 entries, 26 bytes; interior $0000 holes at 2,3,10,11):
       8E C6  AA C6  00 00  00 00  BD C6  C3 C6  CA C6
       D7 C6  DF C6  EA C6  00 00  00 00  0C C7
       targets: $C68E $C6AA (null) (null) $C6BD $C6C3 $C6CA
                $C6D7 $C6DF $C6EA (null) (null) $C70C
       tableEnd = $C68E (entry0)
```

Other real examples:

- Bank 7 `$8ABF JSR $9134`: table `$8AC2-$8AD1` (8 entries):
  `DD 8A 00 00 F0 8A 19 8B 1E 8B 00 00 39 8B 50 8B`
  -> `$8ADD, null, $8AF0, $8B19, $8B1E, null, $8B39, $8B50`.
- Bank 11 `$84ED JSR $860F`: table `$84F0-$850F` (16 entries) with null
  holes at indices 9 (`$8502`) and 14 (`$850C`).

---

## 3. Recovered call sites and decoded targets

Ten `JSR <dispatcher>` sites were recognized in the frozen ROM; zero rejected
candidate patterns. All entry values in the target lists below are CPU
addresses; `null` marks a `$0000` interior hole; duplicate targets are shown
per index.

### 3.1 Fixed window sites (`$AED4`)

| Site | Bank | Table range | Bytes | Entries | Nulls | Targets (by entry index) |
| --- | ---: | --- | ---: | ---: | ---: | --- |
| `$B1B8` | 13 | `$B1BB-$B1C0` | 6 | 3 | 0 | `$B1C1 $B1CE $B1DF` |
| `$B23D` | 13 | `$B240-$B249` | 10 | 5 | 0 | `$B24A $B250 $B259 $B26A $B273` |
| `$B53C` | 13 | `$B53F-$B548` | 10 | 5 | 0 | `$B549 $B5A8 $B5A8 $B5A9 $B63E` |
| `$C55F` | 14 | `$C562-$C581` | 32 | 16 | 0 | `$C58D $C59B $C5B3 $C5B7 $C5C8 $C5CE $C5D4 $C5E6 $C5F9 $C600 $C61E $C670 $C670 $C670 $C670 $C720` |
| `$C671` | 14 | `$C674-$C68D` | 26 | 13 | 4 | `$C68E $C6AA null null $C6BD $C6C3 $C6CA $C6D7 $C6DF $C6EA null null $C70C` |
| `$C721` | 14 | `$C724-$C743` | 32 | 16 | 0 | `$C744 $C770 $C784 $C7A7 $C7B6 $C7BB $C7C2 $C7D1 $C7E1 $C7EA $C7F1 $C806 $C80C $C816 $C81D $C821` |

The `$C671` table contains four `$0000` holes (indices 2,3,10,11); `$C58D`-
`$C720` chain into the two sub-dispatchers at `$C670` (`JSR $AED4` at
`$C671`) and `$C720` (`JSR $AED4` at `$C721`) via entries 11-14 -> `$C670`
and entry 15 -> `$C720`.

### 3.2 Switchable-bank sites (bank-local dispatcher copies)

| Site | Bank | Dispatcher | Table range | Bytes | Entries | Nulls | Targets (by entry index) |
| --- | ---: | --- | --- | ---: | ---: | ---: | --- |
| `$8335` | 11 | `$860F` | `$8338-$8357` | 32 | 16 | 0 | `$8363 $8371 $837F $838B $839C $83A7 $83A7 $83A7 $83A7 $83AE $83AE $83AE $83AE $83AE $83AE $84EC` |
| `$83AF` | 11 | `$860F` | `$83B2-$83CD` | 28 | 14 | 0 | `$83CE $83D2 $83D6 $83F4 $8417 $8459 $8465 $8482 $848F $8493 $84AF $84BE $84CD $84E1` |
| `$84ED` | 11 | `$860F` | `$84F0-$850F` | 32 | 16 | 2 | `$8510 $8539 $854D $8556 $8565 $856D $8574 $857E $858C null $8596 $85A4 $85A8 $85C1 null $85CA` |
| `$8ABF` | 7 | `$9134` | `$8AC2-$8AD1` | 16 | 8 | 2 | `$8ADD null $8AF0 $8B19 $8B1E null $8B39 $8B50` |

Total: 10 call sites, 108 inline table bytes (116 bytes in fixed window; 92
bytes in switchable banks), 8 null entries.

---

## 4. Coverage before/after (fixed window `$A000-$FFFF`)

Baseline = existing recursive fixed disassembly (`punchout-assets/disasm/fixed-bank.json`,
reproduced exactly by `disassembleRecursive` from `$A000/$A008` with
`jsrDepth 8`). After = dispatch-aware recovery with inline tables excluded and
all verified entries.

| Metric | Before | After | Delta |
| --- | ---: | ---: | ---: |
| Total bytes | 24,576 | 24,576 | 0 |
| Code bytes | 12,571 | 14,100 | +1,529 |
| Excluded data bytes (inline tables + embedded table) | 0 | 132 | +132 |
| Raw `.byte` data bytes | 1 | 0 | -1 |
| Unvisited bytes | 12,004 | 10,344 | -1,660 |
| Code bytes % | 51.15% | 57.37% | +6.22 pp |
| Accounted % (code + data) | 51.16% | 57.91% | +6.75 pp |
| Instructions (all) | 6,123 | 6,876 | +753 |
| Code / data instructions | 6,122 / 1 | 6,876 / 0 | +754 / -1 |
| Labels | 786 | 954 | +168 |
| Xrefs | 1,425 | 1,586 | +161 |
| Conflicts | 1 | 0 | -1 |
| Out-of-window xrefs | 46 | 46 | 0 |
| Indirect jumps | 1 (`$AEEE`) | 1 (`$AEEE`) | 0 |
| Entries | 2 | 77 | +75 |

Recovered/corrected details:

- **781 new fixed instructions**; **168 new labels**; **161 new xrefs**.
- **28 previously decoded baseline instructions removed**: 26 lie strictly
  inside inline dispatch table ranges; 2 are misaligned table-chain artifacts
  overlapping newly recovered target code (`$B1C2 AND $3AE6,Y` overlapping
  `$B1C1 STX $39`; `$B54A ORA ($03,X)` overlapping `$B549 LDA $0301`).
- The existing single conflict (`0xC581` vs existing start `0xC582`) was
  caused by the `$C55F` inline table; excluding `$C562-$C581` resolves it
  (`conflictCount = 0`).
- Fixed-window entries (77): `$A000`, `$A008`; unique dispatch table targets;
  fixed trampolines `$FFD0/$FFD3/$FFD6` and their resolved targets
  `$B27A/$B283/$B28F`; plus 19 cross-bank fixed audio helper entries
  (`$F400`, `$F40B`, `$F412`, `$F414`, `$F41B`, `$F41E`, `$F422`, `$F426`,
  `$F429`, `$F44E`, `$F44F`, `$F450`, `$F463`, `$F472`, `$F494`, `$F4CD`,
  `$F4DD`, `$F4EF`, `$F518`) reached from bank 8 code.
- Remaining fixed unvisited bytes: 10,344 across 19 gaps (5,036 zero bytes,
  5,308 non-zero bytes) — predominantly DMC audio sample payloads
  (`$E000-$F3B0`), audio/pitch/envelope tables, fixed data/script tables, and
  zero padding; see Section 9.

### 4.1 Newly recovered fixed instruction ranges

| Bank | Range | Instructions | Bytes | Source |
| ---: | --- | ---: | ---: | --- |
| 13 | `$B1C1-$B1C4` | 2 | 4 | `$B1B8` table target |
| 13 | `$B1CE-$B1F3` | 20 | 38 | `$B1B8` table targets |
| 13 | `$B24A-$B392` | 151 | 329 | `$B23D` targets + bank-7 trampolines `$B27A/$B283/$B28F` -> `$B2xx-$B3xx` |
| 13 | `$B3A3-$B423` | 68 | 129 | bank-7 trampoline routines (`$B3A3`, `$B3EB`) |
| 13 | `$B549-$B54B` | 1 | 3 | `$B53C` target |
| 13 | `$B5A8-$B650` | 76 | 169 | `$B53C` targets |
| 14 | `$C58D-$C5D5` | 39 | 73 | `$C55F` targets |
| 14 | `$C5E6-$C673` | 78 | 142 | `$C55F` targets |
| 14 | `$C68E-$C723` | 75 | 150 | `$C671` targets + `$C721` sub-dispatch |
| 14 | `$C744-$C827` | 125 | 228 | `$C721` targets |
| 15 | `$F400-$F44C` | 35 | 77 | bank-8 calls into fixed audio helpers |
| 15 | `$F44E-$F45D` | 12 | 16 | bank-8 audio helpers |
| 15 | `$F463-$F53B` | 96 | 217 | bank-8 audio helpers |
| 15 | `$FFD0-$FFD8` | 3 | 9 | bank-7 slot trampolines to `$B27A/$B283/$B28F` |

### 4.2 Named recovered/accounted fixed regions

| Region | Code bytes | Excluded data | Unvisited | Instructions | Accounted | Notes |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `$B27A-$B2FF` | 134 | 0 | 0 | 59 | 100% | bank-7 trampoline entry routines; fully code |
| `$B300-$B3FF` | 240 | 16 | 0 | 119 | 100% | 16-byte embedded data table `$B393-$B3A2` (LDA `$B393,Y`/`$B39E,Y`), rest code |
| `$C600-$C7FF` | 454 | 58 | 0 | 242 | 100% | 58 bytes are inline tables `$C674-$C68D` + `$C724-$C743`; all remaining bytes code |
| `$F400-$F53B` | 310 | 0 | 6 | 143 | 98.10% | fixed audio helpers; 6 unvisited bytes include candidate gap `$F45E-$F462` (5b) |
| `$FFD0-$FFD8` | 9 | 0 | 0 | 3 | 100% | `JMP $B27A` / `JMP $B283` / `JMP $B28F` trampolines |

`$C600-$C7FF` has no unvisited bytes once the two inline tables are counted as
data; `$B300-$B3FF` has no unvisited bytes once `$B393-$B3A2` is counted as
embedded data. `$B27A-$B2FF` is fully code.

---

## 5. Bank-7 31-slot dispatch table (all slots resolved)

Bank 7 begins with 31 x 3-byte slots at `$8000 + 3*k` (`$8000-$805C`), selected
by fixed-bank calls to `$8000-$805A` while bank 7 is selected. All 31 slots
are resolved as follows: 30 `JMP` slots, 1 zero-filled unused slot at `$8018`
(index 8), 0 unresolved. Slots `$8051/$8054/$8057` jump to fixed trampolines
`$FFD0/$FFD3/$FFD6` which in turn jump to `$B27A/$B283/$B28F`; all three
trampoline chains were verified byte-for-byte in ROM and their final targets
are recovered in the fixed listing.

| Slot idx | Slot addr | Raw bytes | Status | Raw target | Final resolved target |
| ---: | --- | --- | --- | --- | --- |
| 0 | `$8000` | `4C 74 89` | JMP | `$8974` | `$8974` |
| 1 | `$8003` | `4C 0D 89` | JMP | `$890D` | `$890D` |
| 2 | `$8006` | `4C 1E 88` | JMP | `$881E` | `$881E` |
| 3 | `$8009` | `4C 59 87` | JMP | `$8759` | `$8759` |
| 4 | `$800C` | `4C D0 86` | JMP | `$86D0` | `$86D0` |
| 5 | `$800F` | `4C 6F 8A` | JMP | `$8A6F` | `$8A6F` |
| 6 | `$8012` | `4C E9 85` | JMP | `$85E9` | `$85E9` |
| 7 | `$8015` | `4C 5D 80` | JMP | `$805D` | `$805D` |
| 8 | `$8018` | `00 00 00` | unused | — | — |
| 9 | `$801B` | `4C ED 8D` | JMP | `$8DED` | `$8DED` |
| 10 | `$801E` | `4C 11 8E` | JMP | `$8E11` | `$8E11` |
| 11 | `$8021` | `4C 1F 8E` | JMP | `$8E1F` | `$8E1F` |
| 12 | `$8024` | `4C 23 8E` | JMP | `$8E23` | `$8E23` |
| 13 | `$8027` | `4C 34 8E` | JMP | `$8E34` | `$8E34` |
| 14 | `$802A` | `4C 3B 8E` | JMP | `$8E3B` | `$8E3B` |
| 15 | `$802D` | `4C 53 8E` | JMP | `$8E53` | `$8E53` |
| 16 | `$8030` | `4C BA 8E` | JMP | `$8EBA` | `$8EBA` |
| 17 | `$8033` | `4C C1 8E` | JMP | `$8EC1` | `$8EC1` |
| 18 | `$8036` | `4C C6 8F` | JMP | `$8FC6` | `$8FC6` |
| 19 | `$8039` | `4C D2 8F` | JMP | `$8FD2` | `$8FD2` |
| 20 | `$803C` | `4C F0 8F` | JMP | `$8FF0` | `$8FF0` |
| 21 | `$803F` | `4C 7D 8D` | JMP | `$8D7D` | `$8D7D` |
| 22 | `$8042` | `4C 6C 8D` | JMP | `$8D6C` | `$8D6C` |
| 23 | `$8045` | `4C 72 8D` | JMP | `$8D72` | `$8D72` |
| 24 | `$8048` | `4C 5D 8D` | JMP | `$8D5D` | `$8D5D` |
| 25 | `$804B` | `4C E5 8F` | JMP | `$8FE5` | `$8FE5` |
| 26 | `$804E` | `4C 68 8D` | JMP | `$8D68` | `$8D68` |
| 27 | `$8051` | `4C D0 FF` | JMP | `$FFD0` | `$B27A` via `4C 7A B2` |
| 28 | `$8054` | `4C D3 FF` | JMP | `$FFD3` | `$B283` via `4C 83 B2` |
| 29 | `$8057` | `4C D6 FF` | JMP | `$FFD6` | `$B28F` via `4C 8F B2` |
| 30 | `$805A` | `4C 6F 85` | JMP | `$856F` | `$856F` |

Cross-checks:

- All 30 JMP targets and slot 8's unused status match
  `punchout-assets/analysis/static-notes.json` `bank7Dispatch.slots`.
- Bank-7 OOW fixed callers: 35/35 resolved; every target is one of the valid
  slot addresses.
- Bank-7 local code calls its own dispatcher at `$9134`: site `$8ABF`
  (table `$8AC2-$8AD1`, 8 entries, 2 nulls at `$8AC4` and `$8ACC`).
- Bank-7 recovered stats: entries 33, 1,758 instructions, 3,699 code bytes
  (45.15%), 109 excluded data bytes (`$8000-$805C` stub table 93 bytes +
  `$8AC2-$8AD1` 16 bytes), 4,384 unvisited bytes (data/zero padding), labels
  281, xrefs 376, conflicts 0, direct out-of-bank refs 0.

---

## 6. Bank entry-point verification (banks 6-12)

| Bank | Entry / table | Evidence / first instructions | OOW callers | Recovered key metrics | Status |
| ---: | --- | --- | ---: | --- | --- |
| 6 | `$9000` | `LDA #$00` (`A9 00`); extra OOW target from `$A29A JSR $9000` (`$AA50` selects 6) | 1 | 94 insns, 229 code bytes, 18 xrefs, 16 labels, 0 conflicts | VERIFIED |
| 7 | 31-slot JMP table `$8000-$805C` + `$8ABF` dispatch site | all 31 slots resolved/unused; 3 trampolines to fixed `$B27A/$B283/$B28F` | 35 | 1,758 insns, 3,699 code bytes (45.15%), 109 data bytes, 0 conflicts | VERIFIED |
| 8 | `$8000` direct code | `LDA #$C0; STA $4017; JSR $8025...` (`A9 C0 8D 17 40`) | 3 (`$A031`, `$A690`, `$A72D`) | 1,400 insns, 3,212 code bytes (39.21%), 413 xrefs, 245 labels, 0 conflicts; 84 direct fixed refs to 19 unique `$F4xx` helpers | VERIFIED |
| 9 | `$800E` -> `$824B` | `$800E JMP $824B` (`4C 4B 82`), `$824B LDX #$20` (`A2 20`); single 43-byte routine `$824B-$8272`; `$8000-$800D` and `$8273+` are data/tables | 1 (`$B6A7`) | 21 insns, 43 code bytes (0.52%), 4 xrefs, 5 labels, 0 conflicts | VERIFIED |
| 10 | `$8000` -> `$8087` | `$8000 JMP $8087` (`4C 87 80`), `$8087 TAX` (`AA`); called from `$BE11` when `$04B0` countdown active | 1 (`$BE11`) | 159 insns, 347 code bytes (4.24%), 29 xrefs, 24 labels, 0 conflicts | VERIFIED |
| 11 | 4-slot JMP table `$8000-$800B` | slots `$8000->$8020`, `$8003->$8119`, `$8006->$8319`, `$8009->$8280`; 3 bank-local dispatch sites use copy `$860F` | 5 (`$AA8A/$AA8D/$AA90/$AA99/$AAA2`) | 40 entries, 745 insns, 1,444 code bytes (17.63%), 104 data bytes (12-byte stub table + 92 inline tables), 142 labels, 162 xrefs, 0 conflicts | VERIFIED |
| 12 | none (data/script bank) | `$8000` begins 16-bit pointer table: first words `$9170 $8012 $9341 $9717 $98A7 $0000 $97D9 $9845`; no executable entry | 0 | data-only; no code recovered | VERIFIED DATA-ONLY |

### 6.1 Bank-12 correction and `$A328` attribution

Static notes section 6.2 listed `$A328 JSR $801B` as an inferred **bank 12**
reference. The selector immediately before it is `$A325 JSR $AA54`, which
selects **bank 7** (bank 12 is selected later at `$A332 JSR $AA64`). Therefore
`$A328 JSR $801B` is a bank-7 dispatch call through slot 9 (`$801B`), whose
resolved target is `$8DED` (recovered in bank 7). Bank 12 has no executable
entry point at `$8000` or `$801B`; it is a data/script/palette bank.

---

## 7. Out-of-window (OOW) xref resolution

All **46/46** fixed-window direct references into `$8000-$9FFF` were resolved
by reverse-CFG bank-selector context, mapped through JMP stub tables where
applicable, and verified to point at a recovered instruction (or a recovered
trampoline target):

| Inferred bank | Count | Summary of callers -> targets |
| ---: | ---: | --- |
| 6 | 1 | `$A29A -> $9000` |
| 7 | 35 | `$A209/A3F9->$8030->$8EBA`, `$A257->$801E->$8E11`, `$A328->$801B->$8DED`, `$A344->$8024`, `$A347->$8021`, `$A39F->$8027`, `$A3F4->$8042`, `$A42D->$803F`, `$A432->$8045`, `$A437->$8048`, `$A43C->$804E`, `$A446->$8033`, `$A44B/$A467->$8036`, `$A44E->$8039`, `$A457->$804B`, `$A64F/$A727->$8012`, `$A66D->$8009`, `$A670->$800C`, `$A673->$8006`, `$A676->$8003`, `$A679->$8000`, `$A6B7->$800F`, `$A6BA->$8015`, `$ABE0/$ABF1->$8006`, `$AC72/$AD6C->$803C`, `$AC75/$AD6F->$802A`, `$AC78/$AD72->$802D`, `$B77B->$805A` |
| 8 | 3 | `$A031/$A690/$A72D -> $8000` |
| 9 | 1 | `$B6A7 -> $800E` |
| 10 | 1 | `$BE11 -> $8000` |
| 11 | 5 | `$AA8A -> $8003`, `$AA8D -> $8006`, `$AA90/$AA99 -> $8009`, `$AAA2 -> $8000` |
| **Total** | **46** | **46 resolved, 0 unresolved** |

Cross-check against the 46 items in `punchout-assets/analysis/static-notes.json`:
45 inferred-bank attributions match; the only difference is `$A328->$801B`
(static notes bank 12, actual bank 7 via `$AA54`, resolved `$8DED`). The full
per-xref table (from/to, selector evidence, slot index, resolved target,
status) is in `report.json` under `fixed.oowXrefs.entries`.

The OOW count itself remains 46 in fixed-window coverage metrics (the targets
are still outside the fixed CPU window), but all 46 are now statically
resolved and recovered.

---

## 8. Remaining unknowns / explicit gaps

### 8.1 Null (unused) inline table entries — 8 total

These `$0000` entries are structurally part of their tables but cannot be
dispatched; they are marked null/unresolved with reason in the report.

| Bank | Site | Table base | Index | Entry address | Value/reason |
| ---: | --- | --- | ---: | --- | --- |
| 14 | `$C671` | `$C674` | 2 | `$C678` | `$0000` null pointer (unused/placeholder) |
| 14 | `$C671` | `$C674` | 3 | `$C67A` | `$0000` null pointer |
| 14 | `$C671` | `$C674` | 10 | `$C688` | `$0000` null pointer |
| 14 | `$C671` | `$C674` | 11 | `$C68A` | `$0000` null pointer |
| 7 | `$8ABF` | `$8AC2` | 1 | `$8AC4` | `$0000` null pointer |
| 7 | `$8ABF` | `$8AC2` | 5 | `$8ACC` | `$0000` null pointer |
| 11 | `$84ED` | `$84F0` | 9 | `$8502` | `$0000` null pointer |
| 11 | `$84ED` | `$84F0` | 14 | `$850C` | `$0000` null pointer |

### 8.2 Unvisited code-like candidate ranges — 5 total (not claimed recovered)

These small unvisited gaps decode completely as 6502 instructions with control
flow, but no static reference reaches them. They are explicitly left
unrecovered and marked as candidates in `report.json`
(`unknowns.unreachableCodeCandidates`); they may be dead/unreferenced helper
entry variants or runtime-computed entry points.

| Region | Range | Bytes | Linear decode | Interpretation |
| --- | --- | ---: | --- | --- |
| bank 7 | `$855A-$8561` | 8 | `LDX #$01; BNE $8564; LDX #$02; BNE $8564` | alternate entry variants before `$8562 LDX #$03` (helper called at `$8562` from many sites; `$855A/$855E` have no static xref) |
| bank 7 | `$9128-$9133` | 12 | `STA $EF; LDA #$7F; BNE $910F; STA $EF; LDA #$FF; BNE $910F` | unreferenced helper variants adjacent to `$910B` (mirrors fixed `$AEC8/$AECE` pattern; no JSR found) |
| bank 11 | `$8603-$860E` | 12 | `STA $EF; LDA #$7F; BNE $85E6; STA $EF; LDA #$FF; BNE $85E6` | unreferenced helper variants adjacent to `$85E2`; no JSR found |
| fixed | `$BFCB-$BFD0` | 6 | `LDY #$B0; LDA #$12; BNE $BFF6` | alternate entry variant near `$BFD1` queue routine; no static xref |
| fixed | `$F45E-$F462` | 5 | `LDA $0712; BNE $F466` | alternate entry variant in fixed audio helper block; no static xref |

These candidates are **not** included in recovered code/coverage
and no instruction stream is asserted for them beyond the recorded linear
decode.

### 8.3 Other unresolved/unrecovered areas

- **Bank 12:** data/script/palette bank; no executable entry point. Confirmed
  pointer table at `$8000`; `$A328 JSR $801B` attribution corrected to bank 7.
- **Banks 0-5:** scene/overlay data banks; no verified entry point or dispatch
  table reference in fixed OOW/dispatch analysis. They are not recovered as
  code by this tool (bank 6 only has the single `$9000` OOW entry).
- **Fixed window remaining 10,344 unvisited bytes (19 gaps):** 5,036 zeros +
  5,308 non-zero bytes. These include DMC audio payloads (`$E000-$F3B0`),
  audio period/pitch/envelope tables (`$F53C-$F868`), fixed lookup/script/data
  tables, and zero padding (`$D858-$DFFF`, etc.) — not all unvisited bytes are
  code. They are left unclassified rather than guessed.
- **Switchable bank unvisited bytes:** bank 6 7,963; bank 7 4,384 (mostly data
  and zero tail); bank 8 4,980 (zero padding + `$9000-$9Fxx` data tables);
  bank 9 8,149 (data/descriptors); bank 10 7,845 (data/scripts); bank 11 6,644
  (data/zero) — summarized per region in `report.json`.
- **Indirect JMP:** `$AEEE` (`JMP ($00EE)`) remains the sole fixed indirect
  jump; the three dispatcher copies each end in this indirect jump.
- **Dynamic selector helpers:** `$AA48` (bank `$02`) and `$AA6A` (restore
  `$0E`) are not resolved to a single static bank by design.

---

## 9. Reproduction commands

Run from the repository root (Node built-ins only; no server required):

```text
node tools/punchout/dispatch-recovery.mjs
node tools/punchout/dispatch-recovery.mjs --bank 7 --out punchout-assets/analysis/dispatch
node tools/punchout/dispatch-recovery.mjs --bank 12 --out punchout-assets/analysis/dispatch
node tools/punchout/dispatch-recovery.mjs --json --out punchout-assets/analysis/dispatch
node tools/punchout/dispatch-recovery.mjs --help
node tests/punchout-dispatch-recovery-test.mjs
```

CLI flags:

- `--rom PATH` — input ROM (default `PUNCHOUT_ROM` env or frozen Rev 1 path).
- `--out DIR` — output directory (default `punchout-assets/analysis/dispatch`).
- `--bank N` — restrict output to PRG bank `N` (`0-15`); writes
  `bank-NN-report.json` and `bank-NN-recovered.asm` under `--out`.
- `--json` — print the report (or selected-bank report) as JSON to stdout.
- `--help`, `-h` — usage.

Determinism: all JSON is 2-space UTF-8 with LF and no timestamps; all listings
use LF and sorted canonical order. Default run writes only files under
`punchout-assets/analysis/dispatch/`; existing extraction outputs and
`punchout-assets/manifest.json` are untouched.

---

## 10. Follow-up notes for `PUNCHOUT_DATA_FORMAT.md`

`MD/game/PUNCHOUT_DATA_FORMAT.md` is owned by another agent and was not
modified here. A follow-up edit could fold in:

- Section 6.3: note the three identical dispatcher copies (`$AED4`, `$9134`,
  `$860F`), the 10 call sites, tail-call stack behavior, `$0000` holes, and
  table extent rules; link the recovered call-site/target tables above.
- Section 6.2: correct `$A328->$801B` from inferred bank 12 to **bank 7**
  (`$AA54` selector at `$A325`; slot 9 -> `$8DED`), and adjust the bank counts
  (bank 7: 35, bank 12: 0).
- Sections 1.2/10 and open question 8: mark `$B300-$B3FF` and `$C600-$C7FF`
  as recovered/accounted (`$B27A-$B2FF` fully code; `$B393-$B3A2` embedded
  data; `$C600-$C7FF` code + inline tables), report fixed 6,876 instructions /
  954 labels / 1,586 xrefs / 0 conflicts, and note the 19 recovered fixed
  audio-helper entries in `$F4xx`.
- Section 12.8: replace “not implemented” with a pointer to this note/tool.
