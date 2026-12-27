/**
 * Side index: read-only parsing of a Lance manifest file
 * (`_versions/*.manifest`), for the `_indices` directories its version reads.
 * Lance internals, verified for LanceDB 0.27.2 (Lance 4.0.0) by
 * side-index-lance-facts.test.ts; anything unexpected throws.
 *
 * The last 16 bytes are the u64 LE position of the manifest message, u16 major,
 * u16 minor and `LANC`. A message is a u32 LE length and a protobuf: of
 * `Manifest`, field 3 is the version and field 6 the position of the
 * `IndexSection` message; of `IndexSection`, field 1 repeats `IndexMetadata`
 * (1 = `UUID` message whose field 1 is 16 bytes, 3 = name). The inline
 * transaction also names removed indexes, so a byte search over-counts.
 */

export interface ManifestIndexes {
  version: number;
  /** `uuid` is the `_indices` directory name. */
  indexes: Array<{ uuid: string; name: string }>;
}

interface Field { no: number; int?: bigint; bytes?: Buffer }

function fail(why: string): never {
  throw new Error(`[knowledge-core] lance manifest: ${why}`);
}

function varint(buf: Buffer, at: number): [bigint, number] {
  let value = 0n;
  for (let shift = 0n; shift < 70n && at < buf.length; shift += 7n) {
    const byte = buf[at++];
    value |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) return [value, at];
  }
  return fail('bad varint');
}

/** The fields of the protobuf message that is exactly `buf`. */
function fields(buf: Buffer): Field[] {
  const out: Field[] = [];
  let at = 0;
  while (at < buf.length) {
    let key: bigint;
    let n = 0n;
    [key, at] = varint(buf, at);
    const no = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (wire === 0 || wire === 2) [n, at] = varint(buf, at);
    if (wire === 0) {
      out.push({ no, int: n });
      continue;
    }
    const length = wire === 2 ? Number(n) : wire === 1 ? 8 : wire === 5 ? 4 : fail(`wire type ${wire}`);
    if (at + length > buf.length) fail('field out of bounds');
    out.push({ no, bytes: buf.subarray(at, at + length) });
    at += length;
  }
  return out;
}

/** The message at position `at` of the file, after its u32 LE length. */
function messageAt(buf: Buffer, at: number): Buffer {
  if (at + 4 > buf.length) fail('position out of bounds');
  const end = at + 4 + buf.readUInt32LE(at);
  if (end > buf.length) fail('length out of bounds');
  return buf.subarray(at + 4, end);
}

const bytesOf = (all: Field[], no: number): Buffer | undefined => all.find((f) => f.no === no)?.bytes;

let parseHook: ((parsed: ManifestIndexes) => ManifestIndexes) | null = null;
/** Test seam: rewrites what readManifestIndexes returns (null restores). */
export function setManifestParseHook(hook: ((parsed: ManifestIndexes) => ManifestIndexes) | null): void {
  parseHook = hook;
}

/** The version of one manifest file and the index directories it reads: the
 *  uuids of its index section, not of its inline transaction. */
export function readManifestIndexes(buf: Buffer): ManifestIndexes {
  if (buf.length < 16 || buf.toString('latin1', buf.length - 4) !== 'LANC') fail('no LANC footer');
  const manifest = fields(messageAt(buf, Number(buf.readBigUInt64LE(buf.length - 16))));
  const version = manifest.find((f) => f.no === 3)?.int ?? fail('no version');
  // Absent: a table without indexes.
  const section = manifest.find((f) => f.no === 6)?.int;
  const entries = section === undefined ? [] : fields(messageAt(buf, Number(section))).filter((f) => f.no === 1);
  const indexes = entries.map((entry) => {
    const metadata = fields(entry.bytes ?? fail('bad index entry'));
    const uuid = bytesOf(fields(bytesOf(metadata, 1) ?? fail('index without a uuid')), 1);
    if (uuid?.length !== 16) fail('index uuid is not 16 bytes');
    return {
      uuid: uuid!.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5'),
      name: bytesOf(metadata, 3)?.toString('utf8') ?? '',
    };
  });
  const parsed = { version: Number(version), indexes };
  return parseHook ? parseHook(parsed) : parsed;
}

/** The V2 manifest file name of `version`. */
export function v2ManifestName(version: number): string {
  return `${(2n ** 64n - 1n) - BigInt(version)}.manifest`;
}
