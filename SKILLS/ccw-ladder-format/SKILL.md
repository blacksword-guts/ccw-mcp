---
name: ccw-ladder-format
description: Reference for CCW's Micro800 ladder source format (.stf "QLD" text) - how to read rungs, contacts, coils, branches and function-block calls, and how to author new LD rungs for ccw_write_pou. Use when reading raw .stf files or generating ladder logic for a CCW project.
---

# CCW `.stf` ladder text (QuickLD)

Each POU's source is `<Controller>/<Controller>/Micro850/Micro850/<Pou>.stf`. Layout styling lives in
`<Pou>.AcfMlge` (XML, cosmetic); the compiled ST from the last build is `<POU>.txt`.

```
PROGRAM Main                     (or FUNCTION_BLOCK Name)
#info= QLD
BOF

(*Rung comment - may span lines*)

SOR  [0,1] (**) (**)  XIC  [1,0] (*VAR_A*) (**)  XIO  [2,0] (*_IO_EM_DI_00*) (*DI_Alias*)  OTE  [3,0] (*VAR_Out*) (**)
EOR [4,0]

EOF
#end_info
#info= ID_MAX
NextId=23                        (next auto instance number for operator blocks)
#end_info
END_PROGRAM
```

## Tokens
| Token | Meaning |
|---|---|
| `SOR [0,row] (*label*) (**)` | start of rung; `row` is the rung's grid row (increase by rung height, e.g. +3/+4) |
| `EOR [x,0]` | end of rung; `x` = last column + 1 |
| `XIC [x,y] (*var*) (*alias*)` | normally-open contact |
| `XIO` | normally-closed contact |
| `OTE` | coil; `OTS` set (latch, shown as OTL); `OTR` reset (unlatch, OTU) |
| `BST` / `NXB` / `BND` | branch start / next branch leg / branch end (legs use `y` = 1, 2, ...) |
| `FB [x,y] (*Type*) (*Instance*) ( pins )` | block call |

`[x,y]`: column within the rung and row within the branch (y=0 main line). The second comment after an
operand is the I/O alias, filled automatically for I/O points - write `(**)` when authoring.

## Function-block pins
`( (*IN:IN*)(*operand*) (**)  , (*PT:PT*)(*T#10s*) (**) ; (*Q:Q*)(**) (**)  , (*ET:ET*)(*VAR_ET*) (**) )`
- inputs before `;`, outputs after; each pin is `(*Pin:Pin*)(*operand*)(*alias*)`.
- empty operand `(**)` on `EN`/`IN` = connected to the rung's power flow.
- operators are blocks too: `FB [1,0] (*=*) (*16*) (...)` (comparison, instance is a number),
  `(*1 gain*)` is CCW's MOV/assignment, `(*>=*)`, `(*ANY_TO_REAL*)`, `(*SCALER*)`.
- FB instance variables (e.g. `TON` named `PurgeTimer`) must exist as locals/globals of that type.

## Authoring for `ccw_write_pou` (language LD)
Pass only the rungs (the server adds `#info= QLD`/`BOF`/`EOF` and the PROGRAM wrapper):
```
(*Seal-in start/stop*)

SOR  [0,1] (**) (**)  
 BST  XIC  [1,0] (*Start_PB*) (**)
   NXB  XIC  [1,1] (*Motor_Run*) (**)
 BND
  XIO  [2,0] (*Stop_PB*) (**)  OTE  [3,0] (*Motor_Run*) (**)
EOR [4,0]
```
Declare every variable you use in `variables` (or as a global first). After import, open in CCW and Build
- CCW validates the rung and regenerates the `.AcfMlge` layout. If coordinates are odd, CCW may re-layout;
keep columns increasing left-to-right and rows unique per rung. ST is the lower-risk choice for new logic.

## Neutral text produced by `ccw_read_pou`
`BST XIC(A) NXB XIC(B) BND XIO(C) [TON:Timer1(PT:=T#5s)] OTE(D)` - `Name{Alias}` shows I/O aliases,
`pin:=x` inputs, `pin=>x` outputs.
