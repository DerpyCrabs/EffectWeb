import { expect, it } from 'vitest';
import { compile as compileSource, lint } from './compile';

const checkRender = (source: string) => {
  const text = `import { view } from 'effectweb'; ${source}`;
  const errors = lint(text, 'contract.tsx').filter((issue) => issue.severity === 'error');
  if (errors.length)
    throw new Error(
      errors
        .map((issue) => `${issue.file}:${issue.line}:${issue.column}: ${issue.message}`)
        .join('\n'),
    );
  return compileSource(text, 'contract.tsx').code;
};

it('allows console output while rendering', () => {
  expect(() =>
    checkRender(
      `view(model=>{console.log(model.id);console.warn('slow',model);return <p>{model.id}</p>;});`,
    ),
  ).not.toThrow();
});

it.each([
  `let external='old'; const read=()=>external; view(model=><p>{read()}</p>);`,
  `let external='old'; function read(){return external;} const label=()=>read(); view(model=><p>{label()}</p>);`,
  `const clock=Date; view(model=><p>{clock.now()}</p>);`,
  `const clock={now(){return Date.now()}}; view(model=><p>{clock.now()}</p>);`,
  `const clock={get now(){return Date.now()}}; view(model=><p>{clock.now}</p>);`,
  `const clock=Date; const now=()=>clock.now(); view(model=><p>{now()}</p>);`,
  `let external='old'; const read=()=>external; const alias=read; view(model=><p>{alias()}</p>);`,
  `let external='old'; const read=()=>external; view(model=>{const alias=read;return <p>{alias()}</p>;});`,
])('diagnoses mutable render dependencies hidden by same-file helpers: %s', (source) => {
  expect(() => checkRender(source)).toThrow(/Mutable capture|Read Date/u);
});

it.each([
  `const ambient={count:0}; const read=()=>++ambient.count;`,
  `const ambient={count:0}; function read(){ambient.count=1;return 1;}`,
  `const ambient={count:0}; const mutate=()=>delete ambient.count; const read=mutate;`,
  `const ambient=[]; const read=()=>ambient.push(1);`,
  `const ambient=new Map(); const read=()=>ambient.set('key',1);`,
  `const ambient=[]; const alias=ambient; const mutate=()=>alias.reverse(); const read=()=>mutate();`,
  `const read=(input)=>{const alias=input;alias.count++;return alias.count;};`,
  `const read=(input)=>{const copy={input};copy.input.count++;return 1;};`,
  `const read=(input)=>{const copy=[input];let i=0;copy[i].count++;return 1;};`,
  `const read=()=>globalThis.Date.now();`,
  `const clock=globalThis;const read=()=>clock['Date'].now();`,
  `const read=()=>globalThis.Math.random();`,
  `const read=()=>performance.now();`,
])('rejects mutation and ambient reads through render helper calls: %s', (source) => {
  expect(() => checkRender(`${source} view(model=><b>{read(model.value)}</b>);`)).toThrow(
    /mutate|mutating method|Read /u,
  );
});

it.each([
  `const read=(input)=>{const result=[];result.push(input);return result.length;};`,
  `const read=(input)=>{const result={count:input};result.count++;return result.count;};`,
  `const read=(input)=>{const result={count:input};delete result.count;return 0;};`,
  `const read=(input)=>{const result=[];const alias=result;alias.push(input);return result.length;};`,
  `const read=(input)=>{const result=structuredClone(input);result.nested.count++;return result;};`,
  `const read=(input)=>{const result=input.slice();result.sort();return result.length;};`,
  `const read=(input)=>{let result=input;result++;return result;};`,
  `const read=(input)=>{const globalThis={Date:{now:()=>input}};return globalThis.Date.now();};`,
])('allows pure helpers to mutate their own bindings and fresh buffers: %s', (source) => {
  expect(checkRender(`${source} view(model=><b>{read(model.value)}</b>);`)).toContain('.markup(');
});

it.each([
  `let observer; const observe=()=>{observer=window.innerWidth;return ()=>{};}; const mount=()=>domMount(()=>observe()); view(model=><div use={mount()}/>);`,
  `const mount=()=>domMount(element=>{const width=document.documentElement.clientWidth;element.style.width=width+'px';return ()=>{};}); view(model=><div use={mount()}/>);`,
  `const mount=()=>domMount(element=>Effect.gen(function*(){let visible=true;const motion=window.matchMedia('screen');visible=false;yield* Effect.never;})); view(model=><div use={mount()}/>);`,
  `const mount=()=>domBinding('input',()=>{consume(Math.random(),localStorage.getItem('key'));return ()=>{};}); view(model=><div use={mount()}/>);`,
  `view(model=><div use={domMount(()=>consume(window.innerWidth))}/>);`,
  `const mount=()=>domMount(()=>Effect.tryPromise(async()=>{await import('player');await Promise.resolve();}));view(model=><div use={mount()}/>);`,
])('keeps DOM host callback work deferred through render helpers: %s', (source) => {
  expect(checkRender(`import { domMount, domBinding } from 'effectweb'; ${source}`)).toContain(
    '.markup(',
  );
});

it.each([
  `const acquire=()=>window.innerWidth; const host=()=>domMount(acquire); view(model=><div use={host()}/>);`,
  `view(model=>{const acquire=()=>Math.random();return <div use={domMount(acquire)}/>;});`,
  `const host=()=>{const acquire=()=>window.innerWidth;return domMount(acquire);}; view(model=><div use={host()}/>);`,
  `const host=()=>{const acquire=()=>Math.random();const alias=acquire;return domBinding('data',alias);}; view(model=><div use={host()}/>);`,
  `const mount=domMount; const host=()=>mount(()=>window.innerWidth); view(model=><div use={host()}/>);`,
  `const host=()=>mount(()=>document.title); const first=domMount; const mount=first; view(model=><div use={host()}/>);`,
  `const bind=domBinding; const host=()=>bind('data',()=>document.title); view(model=><div use={host()}/>);`,
  `const host=()=>{function acquire(){return document.title;}return domMount(acquire);}; view(model=><div use={host()}/>);`,
])(
  'preserves deferred acquisition through immutable callback and factory bindings: %s',
  (source) => {
    expect(checkRender(`import { domMount, domBinding } from 'effectweb'; ${source}`)).toContain(
      '.markup(',
    );
  },
);

it.each([
  `const host=()=>{const acquire=()=>window.innerWidth;domMount(acquire);return acquire();}; view(model=><div use={host()}/>);`,
  `view(model=>{const acquire=()=>Math.random();const host=domMount(acquire);return <div use={host}>{acquire()}</div>;});`,
  `const acquire=()=>window.innerWidth;const host=()=>{domMount(acquire);return acquire();}; view(model=><div use={host()}/>);`,
  `const host=()=>{const acquire=()=>Math.random();domMount(acquire);return [1].map(acquire);}; view(model=><div use={host()}/>);`,
  `const host=()=>{const acquire=()=>document.title;const alias=acquire;domMount(alias);return alias();}; view(model=><div use={host()}/>);`,
  `let acquire=()=>window.innerWidth;const host=()=>domMount(acquire);view(model=><div use={host()}/>);`,
  `let mount=domMount;mount=other;const host=()=>mount(()=>window.innerWidth);view(model=><div use={host()}/>);`,
  `let mount=domMount;const host=()=>mount(()=>window.innerWidth);view(model=><div use={host()}/>);`,
  `const mount=domMount;const acquire=()=>window.innerWidth;const host=()=>mount(acquire());view(model=><div use={host()}/>);`,
  `const mount=domMount;const host=()=>mount(make(window.innerWidth));view(model=><div use={host()}/>);`,
  `const bind=domBinding;const host=()=>bind(document.title,()=>{});view(model=><div use={host()}/>);`,
])('checks eager or mutable uses of host callback and factory bindings: %s', (source) => {
  expect(() => checkRender(`import { domMount, domBinding } from 'effectweb'; ${source}`)).toThrow(
    /Read window|Read document|randomness|Mutable capture/u,
  );
});

it('recognizes aliased host imports and the mount subpath', () => {
  expect(
    checkRender(
      `import { domMount as mount } from 'effectweb/mount'; const host=()=>mount(function(){consume(document.title);return ()=>{};}); view(model=><div use={host()}/>);`,
    ),
  ).toContain('.markup(');
});

it.each([
  `const mount=()=>domMount(make(window.innerWidth)); view(model=><div use={mount()}/>);`,
  `const mount=()=>domBinding(document.title,()=>{}); view(model=><div use={mount()}/>);`,
  `const mount=()=>domMount(()=>{},window.runtime); view(model=><div use={mount()}/>);`,
  `const mount=()=>domMount((()=>{consume(document.title);return ()=>{};})()); view(model=><div use={mount()}/>);`,
  `function mount(domMount){return domMount(()=>document.title);} view(model=><div use={mount(model.factory)}/>);`,
  `const mount=()=>{const title=document.title;return domMount(()=>consume(title));}; view(model=><div use={mount()}/>);`,
  `const mount=()=>{consume(Math.random());return domMount(()=>{});}; view(model=><div use={mount()}/>);`,
])('still checks work executed while creating a DOM host: %s', (source) => {
  expect(() => checkRender(`import { domMount, domBinding } from 'effectweb'; ${source}`)).toThrow(
    /Read window|Read document|randomness|Cannot prove/u,
  );
});

it('keeps borrowed model mutations rejected inside DOM host callbacks', () => {
  expect(() =>
    checkRender(
      `import { domMount } from 'effectweb'; view(model=><div use={domMount(()=>{model.items.push(1);})}/>);`,
    ),
  ).toThrow(/mutating method/u);
});

it.each([
  `view(model=><button onClick={()=>{model.items.push(1);}}/>);`,
  `view(model=>{const items=model.items;return <button onClick={()=>{items.reverse();}}/>;});`,
  `view(({items})=><button onClick={()=>{items.splice(0,1);}}/>);`,
  `view(model=><Dialog confirm={()=>{model.items.sort();}}/>);`,
  `view(model=><div>{model.rows.map(row=><button onClick={()=>{row.items.push(1);}}/>)}</div>);`,
])('rejects array mutation through model aliases in callbacks: %s', (source) => {
  expect(() => checkRender(source)).toThrow(/mutating method/u);
});

it('permits event-time randomness without requiring an extracted helper', () => {
  expect(checkRender(`view((model,send)=><button onClick={()=>send(Math.random())}/>);`)).toContain(
    '"onClick":',
  );
  expect(
    checkRender(
      `const random=()=>Math.random();view((model,send)=><button onClick={()=>send(random())}/>);`,
    ),
  ).toContain('"onClick":');
});

it('keeps pure helper locals and event-only work outside render capture checks', () => {
  expect(
    checkRender(
      `const format=(value)=>{let result=value;result+=1;return result;};view(model=><p>{format(model.count)}</p>);`,
    ),
  ).toContain('.markup(');
  expect(
    checkRender(
      `import {component,view} from 'effectweb';component({init:()=>({})},owner=>view(model=>{return <button onClick={()=>owner.task('saved',save(model.draft),'drop')} disabled={model.saved.waiting}/>;}));`,
    ),
  ).toContain('"onClick":');
  expect(
    checkRender(
      `view(model=><button onClick={()=>{const local=[];local.push(model.id);consume(local);}}/>);`,
    ),
  ).toContain('"onClick":');
  expect(
    checkRender(`const clock=Date; view(model=><p>{clock.UTC(model.year,0,1)}</p>);`),
  ).toContain('.markup(');
});

it.each([
  `view((model,send)=>{send({type:'x'});return <p/>;});`,
  `view((model,patch)=><p>{patch({open:true})}</p>);`,
  `view((model,send)=>{const go=()=>send('x');go();return <p/>;});`,
])('rejects dispatching while rendering: %s', (source) => {
  expect(() => checkRender(source)).toThrow(/do not dispatch while rendering/u);
});
it.each([
  `import {component,view} from 'effectweb';component({init:()=>({})},owner=>view(model=>{owner.task('saved',save,'drop');return <p/>;}));`,
  `import {component,view} from 'effectweb';component({init:()=>({})},owner=>view(model=><p>{owner.run('x',work,'drop')}</p>));`,
])('rejects starting component owner work while rendering: %s', (source) => {
  expect(() => checkRender(source)).toThrow(/Cannot prove the target of method (task|run)/u);
});
it('accepts dispatch from handlers, DOM hosts and passed-down callbacks', () => {
  expect(
    checkRender(
      `import {domMount} from 'effectweb';view((model,send)=><button onClick={()=>send('x')} use={domMount(()=>{send('ready');})}>{model.a}</button>);`,
    ),
  ).toContain('"onClick":');
  expect(
    checkRender(`view((model,send)=><Child onDone={()=>send('x')} dispatch={send}/>);`),
  ).toContain('Child(');
});

it('points at the mutation expression and rejects builtin mutations', () => {
  for (const expression of [
    'model.items.sort()',
    'model.items.push(1)',
    'model.cache.set("a", 1)',
    'delete model.title',
    'Math.random()',
  ]) {
    expect(() =>
      checkRender(
        `const Demo = view((model, send) => {\n const title = ${expression};\n return <p>{title}</p>;\n});`,
      ),
    ).toThrow(/(?:contract\.tsx:2:|>\s*2\s*\|)/u);
  }
});

it.each([
  'model.items["sort"]()',
  'model.items[`reverse`]()',
  '(model.items["push"] as Function)(1)',
  'model.items?.["splice"]?.(0, 1)',
  'model.cache["set"]("a", 1)',
  'Math["random"]()',
  '(Math)[`random`]()',
])('checks computed builtin calls like dot notation: %s', (expression) => {
  expect(() => checkRender(`view(model => <p>{${expression}}</p>)`)).toThrow(
    /mutating method|randomness/u,
  );
});

it.each([
  '[...model.items].sort((a, b) => a - b)',
  '([...model.items] as number[])["reverse"]()',
  '[...model.items][`splice`](0, 1)',
])('allows mutation of a fresh array without mutating the snapshot: %s', (expression) => {
  expect(checkRender(`view(model => <p>{(${expression}).join(",")}</p>)`)).toContain('.markup(');
});

it('still checks work inside a fresh-array comparator', () => {
  expect(() =>
    checkRender(
      'view(model => <p>{[...model.items].sort(() => model.other["pop"]()).join(",")}</p>)',
    ),
  ).toThrow('mutating method pop');
  expect(() =>
    checkRender('view(model => <p>{[...model.groups][0].sort().join(",")}</p>)'),
  ).toThrow('mutating method sort');
});

it('keeps computed service actions and shadowed Math methods available', () => {
  expect(
    checkRender(
      `const service={delete:(id)=>window.alert(id)};view(model => <Dialog confirm={() => service["delete"](model.id)} />)`,
    ),
  ).toContain('Dialog({');
  expect(
    checkRender('const Math={random:()=>1};view(model => <p>{Math["random"]()}</p>)'),
  ).toContain('.markup(');
});

it.each([
  'view(model => <p>{document.title}</p>)',
  'view(model => <button onClick={document.getElementById(model.id)} />)',
  'view(model => <p title={(() => document.title)()} />)',
  'view(model => <p title={(() => model.items.sort())()} />)',
  'view((model, send) => <input onChange={event => { model.title = event.currentTarget.value; }} />)',
])('keeps render work and model mutations subject to purity checks: %s', (source) => {
  expect(() => checkRender(source)).toThrow();
});

it('keeps direct spread event callbacks deferred and checks eager spread expressions', () => {
  expect(checkRender(`view(p=><button {...{onClick:()=>window.alert(p.label)}}/>);`)).toContain(
    '...',
  );
  expect(
    checkRender(`view(p=><input {...{onInput:(event)=>{event.currentTarget.value='';}}}/>);`),
  ).toContain('...');
  for (const expression of [
    `{onClick:(()=>window.alert('eager'))()}`,
    `{onClick:make(window.innerWidth)}`,
  ])
    expect(() => checkRender(`view(p=><button {...${expression}}/>);`)).toThrow(
      /Read window|Cannot prove/u,
    );
});

it.each([
  `onClick={(() => window.alert('eager'))()}`,
  `{...{onClick:(() => window.alert('eager'))()}}`,
  `onClick={make(() => window.alert('eager'))}`,
])('does not treat an arbitrary eager event factory as a deferred callback: %s', (attribute) => {
  expect(() => checkRender(`view(model=><button ${attribute}/>);`)).toThrow(
    /Read window|Cannot prove/u,
  );
});

it('treats functions supplied through the model as parent-checked callbacks', () => {
  const source = `import { view, list, entities } from 'effectweb';
view((p) => {
  const shown = p.filter?.(p.items) ?? p.items;
  return <ul>{list(entities(p.fields), (field) => <li>{field.control(shown.length)}</li>)}</ul>;
});`;
  expect(lint(source, 'callbacks.tsx')).toEqual([]);
});

it('still checks captured state, observed snapshots and closures handed to supplied callbacks', () => {
  const captured = `import { view } from 'effectweb';
let external = 'old';
const c = { read() { return external; } };
view(() => <p>{c.read()}</p>);`;
  expect(lint(captured, 'captured.tsx')).toEqual([expect.objectContaining({ code: 'EW2001' })]);
  // An observed controller snapshot is not the view's model; its functions stay unproven.
  const observed = `import { view, observe } from 'effectweb';
import { source } from './source';
view(() => <p>{observe(source, (s) => s.compute())}</p>);`;
  expect(lint(observed, 'observed.tsx')).toEqual([expect.objectContaining({ code: 'EW2001' })]);
  const handed = `import { view } from 'effectweb';
view((p) => <p>{p.each(() => Math.random())}</p>);`;
  expect(lint(handed, 'handed.tsx')).toEqual([expect.objectContaining({ code: 'EW1003' })]);
});

it('allows fresh Array constructor buffers while preserving borrowed element checks', () => {
  expect(checkRender(`view(model => <p>{Array(model.count).fill('..').join('/')}</p>);`)).toContain(
    '.markup(',
  );
  expect(() =>
    checkRender(`view(model => <p>{Array(model.item).map(item => item.count++).join('/')}</p>);`),
  ).toThrow(/mutat/u);
});

it('allows deferred async component loaders but not async DOM handlers or render calls', () => {
  expect(
    checkRender(
      `const load = async () => { const response = await fetch('/data'); return response.json(); }; view(model => <Reader load={load} />);`,
    ),
  ).toContain('Reader');
  expect(() =>
    checkRender(
      `const load = async () => { await fetch('/data'); }; view(model => <button onClick={load} />);`,
    ),
  ).toThrow(/Async work/u);
  expect(() =>
    checkRender(
      `const load = async () => { await fetch('/data'); }; view(model => <Reader value={load()} />);`,
    ),
  ).toThrow(/Async work/u);
  expect(() =>
    checkRender(`view(model => <Reader load={async () => { model.items.push(1); }} />);`),
  ).toThrow(/mutating method/u);
});

it('lets views observe query sources but not create caches while rendering', () => {
  const observed = `import { view, observe } from 'effectweb';
import { querySource } from '@effectweb/query';
import { cache, user } from './queries';
view((model) => <p>{observe(querySource(cache, user, { id: model.id }), (result) => result._tag)}</p>);`;
  expect(lint(observed, 'observed.tsx')).toEqual([]);
  const created = `import { view } from 'effectweb';
import { queryCache } from '@effectweb/query';
view(() => <p>{String(queryCache())}</p>);`;
  expect(lint(created, 'created.tsx')).toEqual([expect.objectContaining({ code: 'EW1003' })]);
});

it.each([
  // A swap on a local copy, reached from a handler.
  `const move=(rows:number[],i:number)=>{const moved=[...rows];[moved[i-1],moved[i]]=[moved[i],moved[i-1]];return moved;}; view(model=><button onClick={()=>move(model.rows,1)}/>);`,
  `view(model=>{let a=1,b=2;[a,b]=[b,a];return <p>{a+b}</p>;});`,
  `view(model=>{let first='',rest:number[]=[];({first,...rest}={first:'x',...{}} as any);return <p>{first}</p>;});`,
])('accepts destructuring assignments to local bindings: %s', (source) => {
  expect(() => checkRender(source)).not.toThrow();
});

it('still rejects destructuring into data the view borrowed', () => {
  expect(() =>
    checkRender(
      `view(model=>{[model.rows[0],model.rows[1]]=[model.rows[1],model.rows[0]];return <p/>;});`,
    ),
  ).toThrow();
});

it('accepts controller actions whose names look like collection methods', () => {
  expect(() =>
    checkRender(
      `view((model:any)=><button onClick={()=>{model.actions.add(1);model.actions.delete(2);model.actions.clear();}}/>);`,
    ),
  ).not.toThrow();
  expect(() =>
    checkRender(`view((model:any)=><button onClick={()=>model.tags.add(1)}/>);`),
  ).toThrow(/mutating method add/u);
});

it('allows numeric writes to private arrays while preserving callable and ownership checks', () => {
  expect(() =>
    checkRender(`
    function tangents(points:number[]) {
      const count=points.length;
      const result=Array.from({length:count},()=>0);
      result[0]=1;
      result[count-1]=2;
      for(let index=0;index<count-1;index+=1) {
        result[index]=index;
        result[index+1]=index*2;
      }
      return result.join(',');
    }
    view(model=><p>{tangents(model.points)}</p>);
  `),
  ).not.toThrow();
  expect(() =>
    checkRender(
      `view(model=>{const values=Array.from({length:2},()=>0);values[model.key]=()=>fetch('/write');return <p>{values.join(',')}</p>;});`,
    ),
  ).toThrow(/provenance/u);
  expect(() =>
    checkRender(
      `view(model=>{const values=[1,2];let index=0;index='map' as any;values[index]=()=>fetch('/write');return <p/>;});`,
    ),
  ).toThrow(/provenance/u);
  expect(() => checkRender(`view(model=>{model.values[model.count-1]=0;return <p/>;});`)).toThrow(
    /mutat/u,
  );
  expect(() =>
    checkRender(
      `view(model=>{const values=[1,2];let index=0;[index]=['map'] as any;values[index]=()=>fetch('/write');return <p/>;});`,
    ),
  ).toThrow(/provenance/u);
  expect(() =>
    checkRender(
      `view(model=>{const read=()=>1;const values=[read];values[model.count-1]=()=>fetch('/write');return <p/>;});`,
    ),
  ).toThrow(/provenance/u);
  expect(() =>
    checkRender(
      `view(()=>{const values=[()=>1];values[0]=()=>fetch('/write');return <p>{values[0]()}</p>;});`,
    ),
  ).toThrow(/provenance/u);
});

it('retains local container provenance after a pure helper returns', () => {
  expect(() =>
    checkRender(`
    function scale() { const ticks=[]; ticks.push(1); return {max:2,ticks}; }
    function chart() { const scaleResult=scale(); return {scale:scaleResult}; }
    view(model=>{ const result=chart(); return <p>{result.scale.ticks.map(tick=>tick).join(',')}</p>; });
  `),
  ).not.toThrow();
  expect(() =>
    checkRender(`
    const ticks=[]; function scale() { ticks.push(1); return {ticks}; }
    view(model=><p>{scale().ticks.join(',')}</p>);
  `),
  ).toThrow(/mutat/);
});

it.each([
  `function merge(input){const rows=[];for(const value of input){const previous=rows.at(-1);if(previous)previous.end=value.end;else rows.push({...value});}return rows;} view(model=><p>{merge(model.ranges).length}</p>);`,
  `function group(input){const groups=new Map();input.forEach(value=>{const group=groups.get(value.key);if(group)group.push(value);else groups.set(value.key,[value]);});return [...groups];}view(model=><p>{group(model.rows).length}</p>);`,
  `function group(input){const groups=[];for(const value of input){const group=groups.find(row=>row.length>0);if(group)group.push(value);else groups.push([value]);}return groups;}view(model=><p>{group(model.rows).length}</p>);`,
  `view(model=>{const defaults={one:'a',two:'b'};const classes=Object.keys(defaults).reduce((acc,key)=>{acc[key]=model[key]||defaults[key];return acc;},{...defaults});return <p class={classes.one}/>;});`,
])('tracks private collection insertion and reducer accumulator ownership: %s', (source) => {
  expect(() => checkRender(source)).not.toThrow();
});

it.each([
  `const rows=[];rows.push(model.row);rows.at(-1).end=2;`,
  `const rows=[];rows.push({...model.row});rows.push(model.row);rows.at(-1).end=2;`,
  `const groups=new Map();groups.set('a',model.rows);groups.get('a').push(2);`,
  `const rows=[];const alias=rows;rows.push({...model.row});alias.push(model.row);rows.at(-1).end=2;`,
  `const rows=[];rows.push({...model.row});rows[0]=model.row;rows.at(-1).end=2;`,
  `const rows=[];rows.push({...model.row});rows.at(-1).nested.end=2;`,
  `model.rows.reduce((acc,row)=>{acc.count++;return acc;},model.seed);`,
  `model.rows.reduce((acc,row)=>{acc.count++;return row;},{});`,
])('does not promote borrowed elements, escaped buffers or reducer seeds: %s', (body) => {
  expect(() => checkRender(`view(model=>{${body}return <p/>;});`)).toThrow();
});

it('recognizes the actual CVA factory and aliases, without trusting similarly named factories', () => {
  expect(() =>
    checkRender(
      `import {cva as variants} from 'class-variance-authority'; const style=variants('base',{variants:{size:{sm:'small'}}});view(model=><p class={style({size:model.size})}/>);`,
    ),
  ).not.toThrow();
  expect(() =>
    checkRender(
      `import {cva} from 'unrelated'; const style=cva('base');view(model=><p class={style(model)}/>);`,
    ),
  ).toThrow();
});

it('permits grouping private arrays before handing them to the native list renderer', () => {
  expect(() =>
    checkRender(
      `import {list} from 'effectweb';view(model=>{const many=model.rows.length>1;const groups=[];for(const row of model.rows){const group=many&&groups.find(items=>items.length>0);if(group)group.push(row);else groups.push([row]);}return <div>{groups.length}{list(groups,items=><p>{items.length}</p>)}</div>;});`,
    ),
  ).not.toThrow();
});

it('recognizes segment only on a proven Intl.Segmenter instance', () => {
  expect(() =>
    checkRender(
      `const segmenter=new Intl.Segmenter(undefined,{granularity:'grapheme'});view(model=><p>{Array.from(segmenter.segment(model.text)).length}</p>);`,
    ),
  ).not.toThrow();
  expect(() =>
    checkRender(`const other=new Map();view(model=><p>{other.segment(model.text)}</p>);`),
  ).toThrow();
  expect(() =>
    checkRender(
      `const segmenter=new Intl.Segmenter();segmenter.segment=()=>Date.now();view(model=><p>{segmenter.segment(model.text)}</p>);`,
    ),
  ).toThrow();
});

it.each([
  `import { markup } from 'effectweb/dom'; view(model => markup(model.tag)({class: model.class}, model.text));`,
  `import { markup as element } from 'effectweb/dom'; const div = element('div'); view(model => div({onClick: () => console.log(model.id)}, model.text));`,
  `import * as dom from 'effectweb/dom'; view(model => dom.markup('div')({title: model.text}));`,
])('recognizes native DOM placement factories: %s', (source) => {
  expect(() => checkRender(source)).not.toThrow();
});

it.each([
  `import { markup } from 'another-library'; view(model => markup('div')({}));`,
  `const markup = () => () => localStorage.setItem('key', 'value'); view(model => markup('div')({}));`,
  `import { markup } from 'effectweb/dom'; view(model => markup('div')({title: Date.now()}));`,
])('does not grant native factory purity to lookalikes or impure arguments: %s', (source) => {
  expect(() => checkRender(source)).toThrow();
});

it('treats native mount composition as a description without allowing render-time effects', () => {
  expect(() =>
    checkRender(`import { composeMounts, domBinding } from 'effectweb';
      const acquire = (element, current) => { element.dataset.value = String(current()); };
      view(model => <div use={composeMounts([model.binding, domBinding(model.value, acquire)])} />);`),
  ).not.toThrow();
  expect(() =>
    checkRender(`import { composeMounts } from 'effectweb';
      view(model => <div use={composeMounts([localStorage.setItem('key', model.value)])} />);`),
  ).toThrow();
});

it('checks the actual projection body when a memoized function is used in render', () => {
  const projection = (body: string) => `import { memoProjection as memo } from 'effectweb/advanced';
    const project = memo((rows, count) => ${body});
    view(m => <p>{project(m.rows, m.limit)}</p>);`;
  expect(() => checkRender(projection('rows.slice(0, count).length'))).not.toThrow();
  expect(() => checkRender(projection('Math.random()'))).toThrow(/random|ambient/iu);
  expect(() => checkRender(projection('rows.push(count)'))).toThrow(/mutat|borrow|push/iu);
});

it('flags constructing a fresh projection in a render', () => {
  const result = lint(
    `import {view} from 'effectweb'; import {memoProjection} from 'effectweb/advanced';
   view(m=>{const select = memoProjection(rows => rows.length); return <p>{select(m.rows)}</p>});`,
    'projection.tsx',
  );
  expect(result.map((issue) => issue.code)).toContain('EW3004');
});
