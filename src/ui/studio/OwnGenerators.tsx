// Own generators (generator.*, .js files) in the asset generator panel: their list, a form for their parameters, a preview.
import { isTauri } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { useEffect, useState } from 'react';
import { useApp } from '../../app/store';
import type { GeneratorDefinition, GeneratorFileParam, ParamValue } from '../../core/generators/definition';
import { useT } from '../../i18n';
import { PickMenu } from '../controls';
import { notifySuccess } from '../toast';
import { ColorRow, FieldRow, smallButton } from './fields';
import { run } from './studioUi';

export type OwnGenerator = GeneratorDefinition & { builtIn: boolean; file?: string };

/** The registered generators; read again whenever the list of files changes. */
export function useOwnGenerators(): readonly OwnGenerator[] {
  const files = useApp((s) => s.preferences.generatorFiles);
  const [list, setList] = useState<readonly OwnGenerator[]>([]);
  useEffect(() => {
    let current = true;
    if (files.length === 0) setList([]);
    else void run<{ generators: OwnGenerator[] }>('generator.list').then((r) => current && r && setList(r.generators.filter((g) => !g.builtIn)));
    return () => {
      current = false;
    };
  }, [files]);
  return list;
}

/** Lets the user pick a generator file; resolves with the name of the generator. */
export async function addGeneratorFile(title: string): Promise<string | undefined> {
  const file = await open({ multiple: false, title, filters: [{ name: 'JavaScript', extensions: ['js', 'mjs'] }] });
  if (!file) return undefined;
  const r = await run<{ registered: { name: string }[] }>('generator.register', { file });
  return r?.registered[0]?.name;
}

export const canAddGenerators = isTauri;

const input = 'h-7 w-full min-w-0 rounded-md border border-line-strong bg-transparent px-2 text-[calc(12px*var(--font-scale))] text-text';

function ParamRow({ name, param, value, onChange }: { name: string; param: GeneratorFileParam; value: ParamValue; onChange: (value: ParamValue) => void }) {
  const title = param.title ?? name;
  if (param.type === 'color') return <ColorRow label={title} value={String(value)} onCommit={(c) => c && onChange(c.slice(0, 7))} />;
  const ranged = param.min !== undefined && param.max !== undefined;
  const step = param.step ?? (param.type === 'integer' ? 1 : ranged ? (param.max! - param.min!) / 100 : 'any');
  return (
    <FieldRow title={title}>
      {param.type === 'boolean' ? (
        <input type="checkbox" aria-label={title} className="justify-self-start accent-[var(--accent)]" checked={value === true} onChange={(e) => onChange(e.currentTarget.checked)} />
      ) : param.type === 'choice' ? (
        <PickMenu<string> label={title} value={String(value)} placeholder={String(value)} options={param.options!.map((o) => ({ value: o, title: o }))} onChange={onChange} />
      ) : param.type === 'string' ? (
        <input type="text" aria-label={title} className={input} value={String(value)} onChange={(e) => onChange(e.currentTarget.value)} />
      ) : ranged ? (
        <div className="flex items-center gap-2">
          <input type="range" aria-label={title} className="min-w-0 flex-1 accent-[var(--accent)]" min={param.min} max={param.max} step={step} value={Number(value)} onChange={(e) => onChange(Number(e.currentTarget.value))} />
          <span className="tnum w-10 shrink-0 text-right text-[calc(11.5px*var(--font-scale))] text-dim">{Number.isInteger(value) ? value : Number(value).toFixed(2)}</span>
        </div>
      ) : (
        <input type="number" aria-label={title} className={input} min={param.min} max={param.max} step={step} value={Number(value)} onChange={(e) => Number.isFinite(e.currentTarget.valueAsNumber) && onChange(e.currentTarget.valueAsNumber)} />
      )}
    </FieldRow>
  );
}

/** Mounted with the generator's name as key, so another generator starts with its own values. */
export function OwnGeneratorForm({ def }: { def: OwnGenerator }) {
  const t = useT().studio.asset;
  const [values, setValues] = useState<Record<string, ParamValue>>({});
  const [picture, setPicture] = useState<string | null>(null);
  return (
    <>
      {def.description && <p className="text-[calc(12px*var(--font-scale))] text-dim">{def.description}</p>}
      {Object.entries(def.params).map(([key, param]) => (
        <ParamRow key={key} name={key} param={param} value={values[key] ?? param.default} onChange={(v) => setValues((s) => ({ ...s, [key]: v }))} />
      ))}
      {picture && <img alt={t.preview} src={`data:image/png;base64,${picture}`} className="w-full rounded-md border border-line" />}
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          className={`${smallButton} flex-1 border-accent text-accent`}
          onClick={async () => {
            const out = await run<{ objects: number }>('generator.run', { name: def.name, params: values });
            if (out) notifySuccess(t.generated(out.objects));
          }}
        >
          {t.generate}
        </button>
        <button
          className={smallButton}
          onClick={async () => {
            const out = await run<{ image: { base64: string } }>('generator.preview', { name: def.name, params: values });
            if (out) setPicture(out.image.base64);
          }}
        >
          {t.preview}
        </button>
        <button className={smallButton} title={def.file} onClick={() => void run('generator.unregister', { name: def.file ?? def.name })}>
          {t.removeFile}
        </button>
      </div>
    </>
  );
}
