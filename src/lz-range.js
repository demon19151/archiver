// Adaptive binary arithmetic coding of LZ tokens. No platform compression API.
const bases = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const extras = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];

function process(input, stream, outputSize, mode, decoding, budget) {
  if (![0,1].includes(mode)) throw new Error('Invalid LZ range mode');
  const probabilities = new Uint16Array(150000).fill(2048);
  let output = decoding ? Buffer.alloc(outputSize) : Buffer.alloc(outputSize+64);
  let written=0;
  const seed=decoding?Buffer.alloc(outputSize*2+Math.ceil(outputSize/8)+16):null;
  let seedAt=0,seedFlag=0,seedBit=0;
  let low=0,high=0xffffffff,code=0,pending=0,byte=0,bits=0,position=0;
  const reserve=()=>{if(written+8>output.length){const grown=Buffer.alloc(output.length*2+64);output.copy(grown);output=grown;}};
  const put = bit => { byte=byte*2+bit; if(++bits===8){reserve();output[written++]=byte;byte=0;bits=0;} };
  const emit = bit => {put(bit);while(pending){put(bit^1);pending--;}};
  const get = () => {if(position>=stream.length*8)throw new Error('Truncated LZ range');return (stream[position>>>3]>>>(7-(position++&7)))&1;};
  if(decoding)for(let n=0;n<32;n++)code=code*2+get();
  const bit = (index,value) => {
    const p=index<0?2048:probabilities[index];
    const split=low+Math.floor((high-low+1)*p/4096);
    const result=decoding?Number(code>=split):value;
    if(result)low=split;else high=split-1;
    if(index>=0){const rate=index>=1024&&index<68000?7:4;probabilities[index]=result?p-(p>>>rate):p+((4096-p)>>>rate);}
    for(;;){
      if(high<0x80000000){if(!decoding)emit(0);}
      else if(low>=0x80000000){if(decoding)code-=0x80000000;else emit(1);low-=0x80000000;high-=0x80000000;}
      else if(low>=0x40000000&&high<0xc0000000){if(decoding)code-=0x40000000;else pending++;low-=0x40000000;high-=0x40000000;}
      else break;
      low*=2;high=high*2+1;if(decoding)code=code*2+get();
    }
    return result;
  };
  const tree=(base,width,value=0)=>{let node=1;for(let shift=width-1;shift>=0;shift--)node=node*2+bit(base+node,(value>>>shift)&1);return node-2**width;};
  const raw=(width,value=0)=>{let result=0;for(let shift=width-1;shift>=0;shift--)result=result*2+bit(-1,(value>>>shift)&1);return result;};
  let at=0,cursor=0,flags=0,flagBit=8,lastMatch=0,lastDistance=1;
  while(at<outputSize){
    if(!decoding&&written>=budget)return null;
    let distance=0,length=1,literal=0;
    if(!decoding){
      if(flagBit===8){if(cursor>=stream.length)throw new Error('Truncated seed');flags=stream[cursor++];flagBit=0;}
      if(flags&(1<<flagBit)){if(cursor>=stream.length)throw new Error('Truncated literal');literal=stream[cursor++];}
      else {let shift=0;do{if(cursor>=stream.length||shift>28)throw new Error('Bad seed');const x=stream[cursor++];distance+=(x&127)*2**shift;shift+=7;if(!(x&128))break;}while(true);length=stream[cursor++]+3;}
      flagBit++;
    }
    const previous=at?(decoding?output[at-1]:input[at-1]):0;
    const match=bit(lastMatch,Number(distance>0));
    if(!match){
      const context=mode===0?0:previous;
      literal=tree(1024+context*256,8,literal);
      if(decoding)output[at]=literal;
      at++;
    }else{
      let slot=0;
      if(!decoding)while(slot<28&&bases[slot+1]<=length)slot++;
      slot=tree(68000+lastMatch*64,5,slot);
      if(slot>28)throw new Error('Bad length slot');
      length=bases[slot]+raw(extras[slot],length-bases[slot]);
      const repeat=bit(68500+Math.min(slot,15),Number(distance===lastDistance));
      if(repeat)distance=lastDistance;
      else{
        let ds=decoding?0:31-Math.clz32(distance);
        ds=tree(69000+Math.min(slot,15)*64,5,ds);
        if(ds>20)throw new Error('Bad distance slot');
        distance=2**ds+raw(ds,distance-2**ds);
      }
      if(distance>at||distance>1048576||at+length>outputSize)throw new Error('Bad LZ reference');
      if(decoding)for(let n=0;n<length;n++)output[at+n]=output[at+n-distance];
      at+=length;lastDistance=distance;
    }
    lastMatch=match;
    if(seed){
      if(!seedBit){seedFlag=seedAt++;}
      if(!match){seed[seedFlag]|=1<<seedBit;seed[seedAt++]=literal;}
      else{let d=distance;while(d>=128){seed[seedAt++]=(d&127)|128;d=Math.floor(d/128);}seed[seedAt++]=d;seed[seedAt++]=length-3;}
      seedBit=(seedBit+1)&7;
    }
  }
  if(!decoding){pending++;emit(low<0x40000000?0:1);reserve();if(bits)output[written++]=byte*2**(8-bits);written+=4;}
  return decoding?{output,seed:seed.subarray(0,seedAt)}:output.subarray(0,written);
}

// Separate encoding hot loop: decoding/output reconstruction branches need not
// execute for every bit. Keep the shared decoder for historical stream checks.
export function lzRangeEncode(input, stream, mode=1, budget=Infinity){
  if(![0,1].includes(mode))throw new Error('Invalid LZ range mode');
  const probabilities=new Uint16Array(150000).fill(2048);
  let output=Buffer.alloc(input.length+64),written=0;
  let low=0,high=0xffffffff,pending=0,byte=0,bits=0;
  const put=bit=>{
    byte=byte*2+bit;
    if(++bits===8){
      if(written+8>output.length){const next=Buffer.alloc(output.length*2+64);output.copy(next);output=next;}
      output[written++]=byte;byte=0;bits=0;
    }
  };
  const emit=bit=>{put(bit);while(pending){put(bit^1);pending--;}};
  const bit=(index,value)=>{
    const probability=index<0?2048:probabilities[index];
    const split=low+Math.floor((high-low+1)*probability/4096);
    if(value)low=split;else high=split-1;
    if(index>=0){const rate=index>=1024&&index<68000?7:4;probabilities[index]=value?probability-(probability>>>rate):probability+((4096-probability)>>>rate);}
    for(;;){
      if(high<0x80000000)emit(0);
      else if(low>=0x80000000){emit(1);low-=0x80000000;high-=0x80000000;}
      else if(low>=0x40000000&&high<0xc0000000){pending++;low-=0x40000000;high-=0x40000000;}
      else break;
      low*=2;high=high*2+1;
    }
  };
  const tree=(base,width,value)=>{let node=1;for(let shift=width-1;shift>=0;shift--){const b=(value>>>shift)&1;bit(base+node,b);node=node*2+b;}};
  const raw=(width,value)=>{for(let shift=width-1;shift>=0;shift--)bit(-1,(value>>>shift)&1);};
  let at=0,cursor=0,flags=0,flagBit=8,lastMatch=0,lastDistance=1;
  while(at<input.length){
    if(written>=budget)return null;
    if(flagBit===8){if(cursor>=stream.length)throw new Error('Truncated seed');flags=stream[cursor++];flagBit=0;}
    const match=Number(!(flags&(1<<flagBit)));flagBit++;
    bit(lastMatch,match);
    if(!match){
      if(cursor>=stream.length)throw new Error('Truncated literal');
      const literal=stream[cursor++],previous=at?input[at-1]:0;
      tree(1024+(mode?previous:0)*256,8,literal);at++;
    }else{
      let distance=0,shift=0;
      for(;;){if(cursor>=stream.length||shift>28)throw new Error('Bad seed');const b=stream[cursor++];distance+=(b&127)*2**shift;shift+=7;if(!(b&128))break;}
      if(cursor>=stream.length)throw new Error('Truncated length');
      const length=stream[cursor++]+3;
      if(!distance||distance>at||distance>1048576||at+length>input.length)throw new Error('Bad LZ reference');
      let slot=0;while(slot<28&&bases[slot+1]<=length)slot++;
      tree(68000+lastMatch*64,5,slot);raw(extras[slot],length-bases[slot]);
      const repeat=Number(distance===lastDistance);bit(68500+Math.min(slot,15),repeat);
      if(!repeat){const ds=31-Math.clz32(distance);tree(69000+Math.min(slot,15)*64,5,ds);raw(ds,distance-2**ds);}
      at+=length;lastDistance=distance;
    }
    lastMatch=match;
  }
  pending++;emit(low<0x40000000?0:1);
  if(bits)output[written++]=byte*2**(8-bits);
  written+=4;
  return output.subarray(0,written);
}
export function lzRangeDecode(payload,size,mode=1){
  const {output,seed}=process(null,payload,size,mode,true,Infinity);
  if(!lzRangeEncode(output,seed,mode).equals(payload))throw new Error('Invalid LZ range termination');
  return output;
}
