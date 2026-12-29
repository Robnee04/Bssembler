const sections = [];
const sectionSizes = [];
const sectionSize = 1;
const mainElt = document.getElementById("main");

const stored = localStorage.getItem("format");
if(stored) {
  importRAW(stored);
} else {
  const firstSection = createSection();
  sections.push(firstSection);
  mainElt.appendChild(firstSection);
}

document.getElementById("reset-sections").addEventListener("click", (event)=>{
  sections.length = 0;
  sectionSizes.length = 0;
  mainElt.innerHTML = "";
  const firstSection = createSection();
  sections.push(firstSection);
  mainElt.appendChild(firstSection);
});

function createSection() {
  const id = sections.length;
  const elt = document.createElement("div");
  elt.dataset.id = id;
  const title = document.createElement("h2");
  const name = document.createElement("span");
  name.contentEditable = true;
  name.innerText = "Section "+(id+1);
  title.appendChild(name);
  const size = document.createElement("span");
  size.contentEditable = true;
  size.innerText = sectionSize;
  sectionSizes[id] = sectionSize;
  
  const stats = document.createElement("span");
  function changeSize(newSize) {
    sectionSizes[getId(elt)] = newSize;
    if(size.innerText != ""+newSize) size.innerText = newSize;
    const start = sum(sectionSizes.slice(0,getId(elt)));
    stats.innerText = start+"-"+(start+sectionSizes[getId(elt)]-1);
  }
  const tempStart = sum(sectionSizes.slice(0,id));
  stats.innerText = tempStart+"-"+(tempStart+sectionSizes[id]-1);
  size.addEventListener("input", (event)=>{
    changeSize(+size.innerText);
  });
  const remove = document.createElement("button");
  remove.innerText = "remove";
  remove.addEventListener("click", (event)=>{
    event.currentTarget.parentNode.parentNode.remove();
    sections.splice(getId(elt), 1);
    sectionSizes.splice(getId(elt), 1);
    for(const section of sections.slice(getId(elt))) {
      section.dataset.id = section.dataset.id-1;
      updateSize(section);
    }
    
  });
  title.appendChild(size);
  title.appendChild(stats);
  title.appendChild(remove);
  
  const content = document.createElement("div");
  content.contentEditable = true;
  content.innerText = "00000000";
  content.classList.add("binary");
  content.dataset.id = sections.length;
  content.addEventListener("input", (event)=>{
    //if(content.innerText.match(/[^01\n]/g)) alert("Illegal data in section");
    const binary = content.innerText.replaceAll("\n","");
    if(Math.ceil(binary.length/8)>sectionSizes[getId(elt)]) changeSize(Math.ceil(binary.length/8));
  });
  elt.appendChild(title);
  elt.appendChild(content);
  return elt;
}

const addSectionElt = document.getElementById("add-section");
addSectionElt.addEventListener("click", (event)=>{
  const newSection = createSection();
  sections.push(newSection);
  mainElt.appendChild(newSection);
});

document.getElementById("export").addEventListener("click", (event)=>{
  let sum = "";
  let format = "";
  for(const section of sections) {
    const size = (+section.children[0].children[1].innerText)*8;
    const bin = section.children[1].innerText.replaceAll("\n", "");
    sum += bin.padEnd(size, "0").slice(0, size);
    const name = section.children[0].children[0].innerText;
    format += `;${name}|${size/8}|${bin}`;
  }
  document.getElementById("result").value = sum.replace(/([01]{1,8})/g, "$1\n");
  localStorage.setItem("format", format);
});

function sum(arr) {
  return arr.reduce((partialSum, a) => partialSum + a, 0);
}

function getId(elt) {
  return +elt.dataset.id;
}

function updateSize(elt) {
    sectionSizes[getId(elt)] = +elt.children[0].children[1].innerText;
    const start = sum(sectionSizes.slice(0,getId(elt)));
    elt.children[0].children[2].innerText = start+"-"+(start+sectionSizes[getId(elt)]-1);
}


document.getElementById("export-raw").addEventListener("click", (event)=>{
  let format = "";
  for(const section of sections) {
    const size = (+section.children[0].children[1].innerText)*8;
    const bin = section.children[1].innerText.replaceAll("\n", "");
    const name = section.children[0].children[0].innerText;
    format += `;${name}|${size/8}|${bin}`;
  }
  document.getElementById("result").value = format;
});

document.getElementById("import").addEventListener("click", (event)=>{
  importRAW(document.getElementById("result").value);
});

function importRAW(stored) {
  sections.length = 0;
  sectionSizes.length = 0;
  mainElt.innerHTML = "";
  let start = 0;
  stored.split(";").slice(1).forEach((section)=>{
    const details = section.split("|");
    const newSection = createSection();
    newSection.children[0].children[0].innerText = details[0];
    newSection.children[0].children[1].innerText = details[1];
    newSection.children[0].children[2].innerText = start+"-"+(start+(+details[1])-1);
    newSection.children[1].innerText = details[2].replace(/([01]{1,8})/g, "$1\n");
    sectionSizes[sectionSizes.length-1] = +details[1];
    sections.push(newSection);
    mainElt.appendChild(newSection);
    start += +details[1];
  });
}
