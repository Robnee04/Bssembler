let bitmap = [];
let wSlide, hSlide, sSlide;
let txtA, txtB, txtC;
let w = 8;
let h = 8;
let iW = Math.min(window.innerWidth-17, window.innerHeight-64);
let box = iW/w;
let width = 0;
let height = 0;

function setup() {
  createCanvas(iW, iW);
  width = iW;
  height = iW;
  for(let i=0; i<8; i++) {
    bitmap.push([]);
  }
  wSlide = createSlider(0, 32, 8);
  wSlide.elt.type = "number";
  hSlide = createSlider(0, 32, 8);
  hSlide.elt.type = "number";
  createElement("br");
  txtA = createElement("textarea");
  // txtA.elt.addEventListener();//load image from binary
  txtB = createElement("textarea");
  txtC = createElement("textarea");
  //document.body.appendChild(p.elt);
  background(100);
  for(let i=0; i<w; i++) {
    for(let j=0; j<h; j++) {
      if(bitmap[i][j]) fill(255);
      else fill(0,0,0,0);
      rect(i*(iW/w), j*(iW*h/w/h), (iW/w), (iW*h/w/h));
    }
  }
}

function draw() {
  
  
  if(w != wSlide.elt.value) {
    w = +wSlide.elt.value;
    for(let i=0; i<w; i++) {
      if(!bitmap[i])bitmap[i] = [];
    }
    if(w>h) {
      resizeCanvas(iW, iW*h/w);
      width = iW;
      height = iW*h/w;
    } else { 
      resizeCanvas(iW*w/h, iW);
      width = iW*w/h;
      height = iW;
    }
    if(w>h) box = iW/w;
    else box = iW/h;
    background(100);
    for(let i=0; i<w; i++) {
      for(let j=0; j<h; j++) {
        if(bitmap[i][j]) fill(255);
        else fill(0,0,0,0);
        rect(i*(box), j*(box), (box), (box));
      }
    }
  }
  if(h != hSlide.elt.value) {
    h = +hSlide.elt.value;
    if(w>h) resizeCanvas(iW, iW*h/w);
    else resizeCanvas(iW*w/h, iW);
    if(w>h) box = iW/w;
    else box = iW/h;
    background(100);
    for(let i=0; i<w; i++) {
      for(let j=0; j<h; j++) {
        if(bitmap[i][j]) fill(255);
        else fill(0,0,0,0);
        rect(i*(box), j*(box), (box), (box));
      }
    }
  }
  
  /*for(let i=0; i<w; i++) {
    for(let j=0; j<h; j++) {
      if(bitmap[i][j]) fill(255);
      else fill(0,0,0,0);
      rect(i*(iW/w), j*(iW*h/w/h), (iW/w), (iW*h/w/h));
    }
  }*/
}
  
function mousePressed(event) {
  paint();
}

function mouseDragged(event) {
  paint();
}

function paint() {
  if(mouseButton === LEFT) {
    if(mouseX >= 0 && mouseX <=width && mouseY >= 0 && mouseY <=height) {
      bitmap[floor(mouseX/(iW/w))][floor(mouseY/(iW*h/w/h))] = 1;
      fill(255);
      rect(floor(mouseX/(box))*(box), floor(mouseY/(box))*(box), (box), (box));
    } 
  } else if (mouseButton === RIGHT) {
    event.preventDefault();
    if(mouseX >= 0 && mouseX <=width && mouseY >= 0 && mouseY <=height) {
      bitmap[floor(mouseX/(iW/w))][floor(mouseY/(iW*h/w/h))]  = 0;
      fill(100);
      rect(floor(mouseX/(box))*(box), floor(mouseY/(box))*(box), (box), (box));
    } 
  }
}

function mouseReleased(event) {
  if (mouseButton === RIGHT) {
    event.preventDefault();
  }
  output();
}
document.addEventListener('contextmenu', event => event.preventDefault());

function keyPressed() {
  if (keyCode === ENTER) {
    output();
  }
}

function output() {
  let bscript = "bmp("+w+", "+h;
  let res = "00001000\n";
  let string = ((w << 2) >>> 2).toString(2);
  while(string.length<8) string = "0"+string;
  res += string;
  string = ((h << 2) >>> 2).toString(2);
  while(string.length<8) string = "0"+string;
  res += "\n"+string;
  string = "";
  for(let i=0; i<h; i++) {
    for(let j=0; j<w; j++) {
      if(bitmap[j][i]) string += "1";
      else string += "0";
      if(string.length == 8) {
        bscript += ", "+parseInt(string, 2);
        res += "\n"+string;
        string = "";
      }
    }
  }
  if(string.length > 0) {
    while(string.length<8) string = string+"0";
    res += "\n"+string;
  }
  //console.log(res);
  txtA.elt.value = res;
  res = "BMP "+w+" "+h+" 0x";
  string = "";
  for(let i=0; i<h; i++) {
    for(let j=0; j<w; j++) {
      if(bitmap[j][i]) string += "1";
      else string += "0";
      if(string.length == 8) {
        res += parseInt(string, 2).toString(16).padStart(2, "0");
        string = "";
      }
    }
  }
  if(string.length > 0) {
    while(string.length<8) string = string+"0";
    res += " "+string;
  }
  txtB.elt.value = res;
  txtC.elt.value = bscript+")";
}