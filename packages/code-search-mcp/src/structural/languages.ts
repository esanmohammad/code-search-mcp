/**
 * The languages ast_grep accepts: each input name maps to the ast-grep
 * languages that parse its files, with the file extensions each one is given.
 * The extensions also pick the candidate files from the text index: its
 * language names are guessed from content (a tsconfig.json is "JSON with
 * Comments", a .php file starting `<?hh` is "Hack"), so they would lose files
 * ast-grep parses.
 */

export interface AstGrepGroup {
  /** The `-l` / rule `language` value ast-grep takes. */
  readonly lang: string;
  /** File extensions ast-grep parses as `lang`, with the dot. Case-sensitive, as ast-grep's are. */
  readonly extensions: readonly string[];
}

export interface StructuralLanguage {
  /** The name shown in answers. */
  readonly name: string;
  readonly groups: readonly AstGrepGroup[];
}

interface Row extends StructuralLanguage { readonly inputs: readonly string[] }

const group = (lang: string, extensions: string): AstGrepGroup => ({ lang, extensions: extensions.split(' ') });
/** A language ast-grep parses as one. */
const one = (name: string, extensions: string, ...aliases: string[]): Row =>
  ({ name, inputs: [name, ...aliases], groups: [group(name, extensions)] });

const ROWS: readonly Row[] = [
  one('go', '.go', 'golang'),
  // ast-grep's typescript grammar skips .tsx files, so typescript runs both.
  { name: 'typescript', inputs: ['typescript', 'ts'], groups: [group('typescript', '.ts .mts .cts'), group('tsx', '.tsx')] },
  one('tsx', '.tsx'),
  one('javascript', '.js .mjs .cjs .jsx', 'js', 'jsx'),
  one('php', '.php'),
  one('python', '.py .pyi', 'py'),
  one('java', '.java'),
  one('kotlin', '.kt .kts', 'kt'),
  one('csharp', '.cs', 'c#', 'cs'),
  one('rust', '.rs'),
  one('ruby', '.rb'),
  one('scala', '.scala'),
  one('swift', '.swift'),
  one('c', '.c .h'),
  one('cpp', '.cc .cpp .cxx .hpp .hh', 'c++'),
  one('bash', '.sh .bash', 'shell', 'sh'),
  one('lua', '.lua'),
  one('elixir', '.ex .exs'),
  one('haskell', '.hs'),
  one('dart', '.dart'),
  one('nix', '.nix'),
  one('solidity', '.sol'),
  one('html', '.html .htm'),
  one('css', '.css'),
  one('json', '.json'),
  one('yaml', '.yaml .yml', 'yml'),
  one('hcl', '.hcl .tf', 'terraform'),
];

const BY_INPUT = new Map<string, StructuralLanguage>(ROWS.flatMap((row) => row.inputs.map((i) => [i, row] as const)));

/** Every name `language` accepts, for the unknown-language error. */
export const STRUCTURAL_LANGUAGE_INPUTS: readonly string[] = [...BY_INPUT.keys()];

/** The language of a `language` argument (name or alias, any case), or null. */
export function resolveStructuralLanguage(value: string): StructuralLanguage | null {
  return BY_INPUT.get(value.trim().toLowerCase()) ?? null;
}

/** The ast-grep language of `group`s that parses `path`, or null when none does ("other extension"). */
export function astGrepLanguageOf(language: StructuralLanguage, path: string): string | null {
  return language.groups.find((g) => g.extensions.some((e) => path.endsWith(e)))?.lang ?? null;
}
