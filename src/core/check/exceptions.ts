// Findings somebody looked at and accepted, each with a reason. An exception hides exactly one finding. DOM-free.
import { z } from 'zod';
import { checkRules, type Finding } from './finding';

export const exceptionSchema = z
  .object({
    model: z.string().min(1).describe('File name with or without extension, or the end of the path ("Props/pub_inn.obj").'),
    rule: z.enum(checkRules),
    objects: z.array(z.string()).max(2).optional().describe('The object names of the finding, in any order; one name when both sides are the same object. Leave it out for findings about the whole model.'),
    materials: z.array(z.string()).max(2).optional().describe('The material names of the finding, in any order; only needed to tell findings of the same objects apart.'),
    area: z.number().finite().min(0).optional().describe('m² that were accepted: when the finding is more than 10 % larger it is shown again.'),
    reason: z.string().trim().min(1).describe('Why this is fine.'),
  })
  .strict();
export type CheckException = z.infer<typeof exceptionSchema>;

const fileSchema = z.union([z.array(exceptionSchema), z.object({ exceptions: z.array(exceptionSchema) })]);

/** The exceptions of a JSON file: a list, or { exceptions: [...] }. */
export function parseExceptions(text: string, path: string): CheckException[] {
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`The exceptions file "${path}" is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = fileSchema.safeParse(json);
  if (parsed.success) return Array.isArray(parsed.data) ? parsed.data : parsed.data.exceptions;
  const list = Array.isArray(json) ? json : (json as { exceptions?: unknown } | null)?.exceptions;
  if (!Array.isArray(list)) throw new Error(`The exceptions file "${path}" must hold a list, or { "exceptions": [...] }`);
  for (const [i, entry] of list.entries()) {
    const one = exceptionSchema.safeParse(entry);
    if (!one.success) throw new Error(`The exceptions file "${path}", entry ${i + 1}: ${one.error.issues.map((x) => `${x.path.join('.') || 'entry'}: ${x.message}`).join('; ')}`);
  }
  throw new Error(`The exceptions file "${path}" cannot be read`);
}

const slashes = (path: string) => path.replace(/\\/g, '/').toLowerCase();
const bare = (path: string) => path.replace(/\.(lowpo|obj|glb|gltf)$/, '');

export function sameModel(model: string, file: string): boolean {
  const wanted = slashes(model);
  const path = slashes(file);
  const ends = (whole: string, end: string) => whole === end || whole.endsWith(`/${end}`);
  return ends(path, wanted) || ends(bare(path), wanted);
}

const key = (names: readonly string[]) => [...new Set(names)].sort().join('\n');

function matches(e: CheckException, f: Finding): boolean {
  if (e.rule !== f.rule) return false;
  const sides = [f.a, f.b].filter((side) => side !== undefined);
  if (key(e.objects ?? []) !== key(sides.map((side) => side.object))) return false;
  if (e.materials && key(e.materials) !== key(sides.flatMap((side) => (side.material === null ? [] : [side.material])))) return false;
  return e.area === undefined || f.area === undefined || f.area <= e.area * 1.1 + 1e-6;
}

export class Exceptions {
  private readonly used = new Set<CheckException>();
  private readonly several = new Map<CheckException, number>();
  hidden = 0;

  constructor(readonly list: readonly CheckException[]) {}

  /** The findings of one file without the accepted ones. */
  apply(file: string, findings: readonly Finding[]): Finding[] {
    const drop = new Set<Finding>();
    for (const e of this.list) {
      if (!sameModel(e.model, file)) continue;
      const found = findings.filter((f) => matches(e, f));
      if (found.length > 1) {
        // Hiding one of several would be a guess.
        this.several.set(e, found.length);
        this.used.add(e);
      } else if (found.length === 1) {
        this.used.add(e);
        drop.add(found[0]);
      }
    }
    this.hidden += drop.size;
    return drop.size > 0 ? findings.filter((f) => !drop.has(f)) : [...findings];
  }

  /** Exceptions that fit no finding although their model was checked with their rule. */
  unused(files: readonly string[], rules: readonly string[]): CheckException[] {
    return this.list.filter((e) => !this.used.has(e) && rules.includes(e.rule) && files.some((file) => sameModel(e.model, file)));
  }

  /** Exceptions that fit more than one finding, so that they hid none. */
  ambiguous(): { exception: CheckException; findings: number }[] {
    return [...this.several].map(([exception, findings]) => ({ exception, findings }));
  }
}
