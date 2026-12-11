import { randomBytes } from './compression.js';

// New, independently generated coverage. No TestFile content, extensions or
// filenames participate in encoder decisions.
export function generalityFixtures(seed = 0x76a59b31) {
  let state = seed;
  const next = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; };
  const choose = values => values[next() % values.length];
  const subjects = ['A storage node', 'The historian', 'An impatient reader', 'Our compiler', 'Their colleague', 'A coastal station', 'This experiment', 'The second chapter', 'An old manuscript'];
  const verbs = ['records', 'reconstructs', 'compares', 'examines', 'describes', 'translates', 'preserves', 'questions', 'measures', 'revisits'];
  const objects = ['a changing landscape', 'several independent observations', 'the unexpected result', 'each original document', 'a sequence of measurements', 'an unusual proposal', 'the previous explanation', 'a fragment of the conversation'];
  const endings = ['because the available evidence has changed.', 'although no two samples are identical.', 'while the remaining details are still uncertain.', 'and includes a dated annotation.', 'before the next scheduled observation.', 'without changing any original characters.'];
  const prose = Buffer.from(Array.from({ length: 1600 }, (_, n) => `${choose(subjects)} ${choose(verbs)} ${choose(objects)} ${choose(endings)}${n % 7 ? ' ' : '\n\n'}`).join(''));
  const multilingual = Buffer.from(Array.from({ length: 900 }, (_, n) => choose([
    `Наблюдение ${n}: температура ${next() % 70 - 20} °C; архив сохраняет каждую букву и знак.\n`,
    `記録 ${n}：観測値 ${next() % 1000}、元の情報をそのまま復元します。\n`,
    `الملاحظة ${n}: القيمة ${next() % 1000}، مع الحفاظ على النص الأصلي.\n`,
    `Entrée ${n} : résultat ${next() % 1000}, caractères accentués et ponctuation préservés.\n`
  ])).join(''));
  const logs = Buffer.from(Array.from({ length: 2400 }, (_, n) =>
    `2026-03-${String(n % 28 + 1).padStart(2,'0')}T${String(n % 24).padStart(2,'0')}:17:${String(n % 60).padStart(2,'0')}Z ${choose(['INFO','WARN','DEBUG','ERROR'])} worker=${next() % 24} request=${next().toString(16)} ${choose(['connected','retry scheduled','cache miss','completed','timed out'])} elapsed=${next() % 9000}ms\n`).join(''));
  const source = Buffer.from(Array.from({ length: 1000 }, (_, n) =>
    `export function handler${n}(request, options = {}) {\n  const value = request.fields[${next() % 400}];\n  if (value === undefined) return { status: ${choose([200,400,404,503])}, message: '${choose(objects)}' };\n  return options.transform(value, ${next() % 9999});\n}\n`).join(''));
  const xml = Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n<catalog>\n' + Array.from({length:650},(_,n)=>
    `  <entry id="${next().toString(16)}" category="${n % 23}"><title>${choose(subjects)} ${choose(verbs)}</title><value>${next() % 100000}</value><note>${choose(endings)}</note></entry>\n`).join('') + '</catalog>\n');
  const csv = Buffer.from('record;date;description;reading\r\n' + Array.from({length:1100},(_,n)=>
    `${n};2026-04-${n % 28 + 1};"${choose(objects)}; ${choose(endings)}";${next() % 100000 / 100}\r\n`).join(''));
  const json = Buffer.from(JSON.stringify({version:3,groups:Array.from({length:120},(_,n)=>({name:`section-${n}`,values:Array.from({length:12},()=>({key:next().toString(36),enabled:!!(next()%2),label:choose(objects),reading:next()%10000}))}))},null,2));
  const binary = Buffer.alloc(160000);
  for(let at=0;at+32<=binary.length;at+=32){binary.writeUInt32LE(at/32,at);binary.writeDoubleLE(Math.sin(at/357),at+4);randomBytes(12,next()).copy(binary,at+12);binary.writeUInt32LE(next()%47,at+24);}
  const distant = randomBytes(48000, seed);
  const mixed = Buffer.concat([prose.subarray(0,32000),randomBytes(32000,next()),prose.subarray(32000,96000),Buffer.alloc(48000),randomBytes(24000,next())]);
  return [
    ['prose',prose], ['multilingual',multilingual], ['logs',logs], ['source',source],
    ['nested-json',json], ['xml',xml], ['quoted-csv',csv], ['utf16le',Buffer.from(multilingual.toString('utf8'),'utf16le')],
    ['binary-records-new',binary], ['mixed-regions',mixed],
    ['distant-repeat',Buffer.concat([distant,randomBytes(140000,next()),distant])],
    ['unpredictable',randomBytes(196608,next())],
    ['short-prose',prose.subarray(718,2317)], ['short-unicode',multilingual.subarray(0,2300)]
  ];
}
