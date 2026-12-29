import { Parser } from "./parser.js";
import { Codegen, Bssemblygen } from "./codegen.js";

const parser = new Parser();

const program = `var wow = 1
var hmm = 69
wow = hmm
add(1, 2, wow)`;

const result = parser.parse(program);
// console.log(JSON.stringify(result, null, 2));

const codegen = new Codegen();
let code = codegen.parse(result);
// console.log(code);
const bssemblygen = new Bssemblygen();
code = bssemblygen.parse(result);
// console.log(code);

function compileBscript(code) {
  document.getElementById("compiler-errors").innerText  = "";
  code = code.replace(/;.*?$/gm, "");
  code = code.replace(/^\n+/, "").replace(/\n+$/, "");
  code = code.replace(/(?<=^|\s|\n|\(|,)0x(([0-9A-Z]{1,2})+)(?=$|\s|\n|\)|,)/ig, (match, p1) => {
    let res = "";
    for(let str of p1.match(/.{1,4}/gi)) {
      res += parseInt(str, 16)+" ";//hex2bin(str).padStart(8, '0')+"\n";
    }
    return res.slice(0, -1);
  });
  // code = code.replace(/(?<=^|\s|\n|\(|,)(\d+)([a-zA-Z]\d+)(?=$|\s|\n|\)|,)/ig, (match, p1, p2) => {
  //   if(p2 == "u16") {
  //     let major = Math.floor(parseInt(p1)/256);
  //     let minor = parseInt(p1)%256;
  //     return major+", "+minor;
  //   } else {
  //     return p1;
  //   }
  // });
  // console.log(code);
  try {
    const AST = parser.parse(code);
    const bssemblyCode = bssemblygen.parse(AST);
    bssemblyElt.value = bssemblyCode.replace(/(jmp)\n/ig, "$1 ");
    updateLines(bssemblyLines, bssemblyElt.value);
    console.log(bssemblygen.registries);
    setBuildState("compiled");
  } catch (error) {
    console.log(error);
    document.getElementById("compiler-errors").innerText += error.message;
    setBuildState("error");
  }
}

compileBscript(bscriptElt.value);
bssembly(bssemblyElt.value);
readable(bssemblyElt.value); 
updateLines(binaryLines, binary.value);
document.getElementById("bscript-syntax").innerHTML = syntaxBscript(bscriptElt.value);
binary.addEventListener("input", (e)=>{
  updateLines(binaryLines, e.target.value);
});

document.getElementById("bscript-compile-v2").addEventListener("click", () => {
  localStorage.setItem("bscript", bscriptElt.value);
  compileBscript(bscriptElt.value);
  bssembly(bssemblyElt.value);
  readable(bssemblyElt.value);
});

document.getElementById("binary-emulate-v2").addEventListener("click", () => {
  document.getElementById("log").innerText  = "";
  document.getElementById("popup").classList.toggle("hidden");
  document.getElementById("main").style.display = "none";
  localStorage.setItem("bscript", bscriptElt.value);
  if(bscriptElt.value != "") {
	compileBscript(bscriptElt.value);
  }
  if(bssemblyElt.value != "") {
	bssembly(bssemblyElt.value);
  }
  readable(bssemblyElt.value);
  emulate(binary.value);
  document.getElementById("screen").focus({ preventScroll: true });
});