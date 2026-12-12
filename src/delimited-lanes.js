// Byte-exact column transpose. Quoted separators and newlines stay inside a
// field. Delimiters themselves, whitespace and an incomplete tail are retained.
function put(value,out){do{out.push((value&127)|(value>=128?128:0));value=Math.floor(value/128);}while(value);}
function get(input,state){let value=0;for(let shift=0;shift<=28;shift+=7){if(state.at>=input.length)throw new Error('Truncated field');const b=input[state.at++];value+=(b&127)*2**shift;if(!(b&128))return value;}throw new Error('Invalid field length');}
export function splitDelimited(input){
  for(const separator of [44,59,9]){
    const rows=[];let row=[],start=0,quoted=false,end=0,width=0,valid=true;
    for(let at=0;at<input.length;at++){
      if(input[at]===34){if(quoted&&input[at+1]===34){at++;continue;}quoted=!quoted;}
      if(!quoted&&(input[at]===separator||input[at]===10)){
        row.push(input.subarray(start,at+1));start=at+1;
        if(input[at]===10){
          if(!width)width=row.length;
          if(width<2||width>64||row.length!==width){valid=false;break;}
          rows.push(row);row=[];end=start;
        }
      }
    }
    if(!valid||rows.length<8||end<input.length*0.8)continue;
    const parts=[];
    for(let column=0;column<width;column++)for(const row of rows){const header=[];put(row[column].length,header);parts.push(Buffer.from(header),row[column]);}
    parts.push(input.subarray(end));
    return {raw:Buffer.concat(parts),rows:rows.length,width};
  }
  return null;
}
export function joinDelimited(raw,rows,width,size){
  if(rows<8||width<2||width>64||rows*width>size)throw new Error('Invalid table dimensions');
  const columns=[],state={at:0};let bytes=0;
  for(let column=0;column<width;column++){
    const fields=[];
    for(let row=0;row<rows;row++){
      const length=get(raw,state);
      if(!length||length>raw.length-state.at||length>size-bytes)throw new Error('Invalid field');
      fields.push(raw.subarray(state.at,state.at+length));state.at+=length;bytes+=length;
    }
    columns.push(fields);
  }
  if(bytes+raw.length-state.at!==size)throw new Error('Table size mismatch');
  const output=Buffer.alloc(size);let at=0;
  for(let row=0;row<rows;row++)for(let column=0;column<width;column++){const field=columns[column][row];field.copy(output,at);at+=field.length;}
  raw.copy(output,at,state.at);return output;
}
