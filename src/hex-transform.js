// Pack long lowercase hexadecimal runs; all other bytes, including the escape
// marker, are preserved. No known identifiers or built-in text dictionary.
export function hexPack(input) {
  const parts=[];let literal=0;
  const isHex=x=>(x>=48&&x<=57)||(x>=97&&x<=102);
  const flush=end=>{
    for(let at=literal;at<end;at++)if(input[at]===255){parts.push(input.subarray(literal,at+1),Buffer.from([0]));literal=at+1;}
    parts.push(input.subarray(literal,end));literal=end;
  };
  for(let at=0;at<input.length;){
    if(!isHex(input[at])){at++;continue;}
    let end=at+1;while(end<input.length&&isHex(input[end]))end++;
    if(end-at>=12&&end-at<=254){
      flush(at);const length=end-at,data=Buffer.alloc(Math.ceil(length/2));
      for(let i=0;i<length;i++){const x=input[at+i],v=x<=57?x-48:x-87;data[i>>>1]|=v<<(i&1?0:4);}
      parts.push(Buffer.from([255,length]),data);literal=end;
    }
    at=end;
  }
  flush(input.length);const output=Buffer.concat(parts);
  return output.length<input.length?output:null;
}

export function hexUnpack(input,size) {
  const output=Buffer.alloc(size);let written=0;
  const digit=x=>x<10?48+x:87+x;
  for(let at=0;at<input.length;){
    const x=input[at++];
    if(x!==255){if(written>=size)throw new Error('Hex overflow');output[written++]=x;continue;}
    if(at>=input.length)throw new Error('Truncated hex marker');
    const count=input[at++];
    if(!count){if(written>=size)throw new Error('Hex overflow');output[written++]=255;continue;}
    if(count<12||count===255||written+count>size||at+Math.ceil(count/2)>input.length)throw new Error('Invalid hex run');
    for(let i=0;i<count;i++)output[written++]=digit((input[at+(i>>>1)]>>>(i&1?0:4))&15);
    if((count&1)&&(input[at+(count>>>1)]&15))throw new Error('Invalid hex padding');
    at+=Math.ceil(count/2);
  }
  if(written!==size)throw new Error('Hex size mismatch');
  return output;
}
