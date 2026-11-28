import { XlsxError, XLSX_LIMITS, type XlsxLimits } from './errors.js';
import { parseXml } from './xml.js';
import { openXlsxZip, type XlsxZip } from './zip.js';

export interface XlsxPackage {
  zip: XlsxZip;
  sheetPath: string;
  sharedStringsPath: string | null;
  stylesPath: string | null;
  date1904: boolean;
}

/** Metadata parts read here are tiny in real workbooks; sheets and shared strings are not. */
export const XLSX_METADATA_MAX_BYTES = 2 * 1024 * 1024;

type Attributes = Readonly<Record<string, string>>;
type Relationship = { id: string; type: string; target: string; mode: string | undefined };

/** Content types of VBA, Excel 4 macro sheets, dialog sheets and ActiveX controls. */
const MACRO_CONTENT_TYPE =
  /macroenabled|vbaproject|macrosheet|intlmacrosheet|dialogsheet|activex/iu;
/** Relationship types that point at the same kinds of parts, wherever they are stored. */
const MACRO_RELATIONSHIP =
  /\/(?:vbaProject|activeXControl|activeXControlBinary|(?:xl)?(?:intl)?macrosheet|dialogsheet)$/iu;
const WORKBOOK_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';
const WORKSHEET_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';

const fail = (reason: ConstructorParameters<typeof XlsxError>[0]): never => {
  throw new XlsxError(reason);
};

async function scanXml(
  zip: XlsxZip,
  path: string,
  open: (name: string, attrs: Attributes, stack: readonly string[]) => void,
): Promise<string> {
  const stack: string[] = [];
  let root = '';
  await parseXml(
    zip.read(path),
    {
      open(name, attrs) {
        if (stack.length === 0) root = name;
        stack.push(name);
        open(name, attrs, stack);
      },
      close() {
        stack.pop();
      },
    },
    { maxTotalBytes: XLSX_METADATA_MAX_BYTES },
  );
  return root;
}

async function relationships(zip: XlsxZip, path: string): Promise<Relationship[]> {
  const result: Relationship[] = [];
  const root = await scanXml(zip, path, (name, attrs, stack) => {
    if (name === 'Relationship' && attrs.Type && MACRO_RELATIONSHIP.test(attrs.Type))
      fail('macro_enabled');
    if (stack.length === 2 && name === 'Relationship' && attrs.Id && attrs.Type && attrs.Target)
      result.push({ id: attrs.Id, type: attrs.Type, target: attrs.Target, mode: attrs.TargetMode });
  });
  if (root !== 'Relationships') fail('invalid_workbook');
  return result;
}

function resolveTarget(source: string, target: string): string {
  if (!target || target.includes('\\') || target.startsWith('//')) fail('invalid_workbook');
  const parts = target.startsWith('/') ? [] : source.split('/').slice(0, -1);
  for (const part of target.replace(/^\//u, '').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length === 0) fail('invalid_workbook');
      parts.pop();
    } else parts.push(part);
  }
  if (!parts.length) fail('invalid_workbook');
  return parts.join('/');
}

function usedTarget(source: string, relationship: Relationship): string {
  if (relationship.mode?.toLowerCase() === 'external') fail('invalid_workbook');
  return resolveTarget(source, relationship.target);
}

function findRelationship(list: readonly Relationship[], id: string): Relationship {
  const found = list.filter((relationship) => relationship.id === id);
  if (found.length !== 1) fail('invalid_workbook');
  return found[0]!;
}

export async function openXlsxPackage(
  input: Uint8Array,
  limits: XlsxLimits = XLSX_LIMITS,
): Promise<XlsxPackage> {
  const zip = await openXlsxZip(input, limits);
  for (const name of zip.names) {
    const lower = name.toLowerCase();
    if (
      /(?:^|\/)vbaproject[^/]*\.bin$/u.test(lower) ||
      /(?:^|\/)vbadata\.xml$/u.test(lower) ||
      ['xl/macrosheets/', 'xl/dialogsheets/', 'xl/activex/'].some((prefix) =>
        lower.startsWith(prefix),
      )
    )
      fail('macro_enabled');
  }
  if (!zip.has('[Content_Types].xml')) fail('not_xlsx');

  const overrides = new Map<string, string>();
  const defaults = new Map<string, string>();
  const contentRoot = await scanXml(zip, '[Content_Types].xml', (name, attrs, stack) => {
    const value = attrs.ContentType;
    if (value && MACRO_CONTENT_TYPE.test(value)) fail('macro_enabled');
    if (stack.length !== 2 || !value) return;
    if (name === 'Override' && attrs.PartName) {
      const part = attrs.PartName.startsWith('/') ? attrs.PartName.slice(1) : attrs.PartName;
      overrides.set(part.toLowerCase(), value);
    } else if (name === 'Default' && attrs.Extension)
      defaults.set(attrs.Extension.toLowerCase(), value);
  });
  if (contentRoot !== 'Types') fail('not_xlsx');
  /** The Override of the part, else the Default of its extension (OPC part names fold case). */
  const contentTypeOf = (path: string): string | undefined => {
    const part = path.toLowerCase();
    const dot = part.lastIndexOf('.');
    return (
      overrides.get(part) ??
      (dot > part.lastIndexOf('/') ? defaults.get(part.slice(dot + 1)) : undefined)
    );
  };

  if (!zip.has('_rels/.rels')) fail('not_xlsx');
  const rootRelations = await relationships(zip, '_rels/.rels');
  const workbookRelation = rootRelations.filter((relationship) =>
    relationship.type.endsWith('/officeDocument'),
  );
  if (workbookRelation.length !== 1) fail('not_xlsx');
  const workbookPath = usedTarget('', workbookRelation[0]!);
  if (contentTypeOf(workbookPath) !== WORKBOOK_TYPE) fail('not_xlsx');
  if (!zip.has(workbookPath)) fail('invalid_workbook');

  let date1904 = false;
  let sheetCount = 0;
  let sheetId = '';
  const workbookRoot = await scanXml(zip, workbookPath, (name, attrs, stack) => {
    if (name === 'workbookPr' && stack.length === 2)
      date1904 = attrs.date1904 === '1' || attrs.date1904 === 'true';
    if (name === 'sheet' && stack.length === 3 && stack[1] === 'sheets') {
      sheetCount++;
      if (sheetCount > 1) fail('multiple_sheets');
      const ids = Object.keys(attrs).filter((key) => /^[^:]+:id$/u.test(key));
      sheetId = ids.length === 1 ? attrs[ids[0]!]! : '';
    }
  });
  if (workbookRoot !== 'workbook' || sheetCount === 0 || !sheetId) fail('invalid_workbook');

  const slash = workbookPath.lastIndexOf('/') + 1;
  const relsPath = `${workbookPath.slice(0, slash)}_rels/${workbookPath.slice(slash)}.rels`;
  if (!zip.has(relsPath)) fail('invalid_workbook');
  const workbookRelations = await relationships(zip, relsPath);
  const sheetRelation = findRelationship(workbookRelations, sheetId);
  if (!sheetRelation.type.endsWith('/worksheet')) fail('invalid_workbook');
  const sheetPath = usedTarget(workbookPath, sheetRelation);
  if (!zip.has(sheetPath) || contentTypeOf(sheetPath) !== WORKSHEET_TYPE) fail('invalid_workbook');

  const optionalPath = (typeSuffix: string): string | null => {
    const found = workbookRelations.filter((relationship) =>
      relationship.type.endsWith(typeSuffix),
    );
    if (!found.length) return null;
    if (found.length !== 1) fail('invalid_workbook');
    const path = usedTarget(workbookPath, found[0]!);
    if (!zip.has(path)) fail('invalid_workbook');
    return path;
  };
  return {
    zip,
    sheetPath,
    sharedStringsPath: optionalPath('/sharedStrings'),
    stylesPath: optionalPath('/styles'),
    date1904,
  };
}
