import { fetchRobotsPolicy } from '../../robots.js';
import type { NormalizedPermit } from '../types.js';
import { SchemaError, SourceAccessError } from './socrata.js';
import type { PermitSource, SourceContext } from './source.js';

/**
 * City of San José building permits issued in the last 30 days, from San José Open Data (CC0):
 * https://data.sanjoseca.gov/dataset/last-30-days-building-permits (CSV download; the portal's robots.txt disallows /api/).
 *
 * The rows carry applicant, owner and contractor columns that mix business and personal names. Those columns are
 * never read: only permit, work, value, address and parcel fields are kept.
 */
const BASE_URL = 'https://data.sanjoseca.gov';
const RESOURCE = '045b3678-e923-4002-b696-300955bc6d06';
const FIELDS = ['FOLDERNUMBER', 'FOLDERDESC', 'FOLDERNAME', 'SUBTYPEDESCRIPTION', 'WORKDESCRIPTION', 'ISSUEDATE', 'PERMITVALUATION', 'DWELLINGUNITS', 'gx_location', 'ASSESSORS_PARCEL_NUMBER'] as const;
const REQUIRED = ['FOLDERNUMBER', 'WORKDESCRIPTION', 'ISSUEDATE'] as const;
/** Public file link from the dataset page (allowed by robots.txt, unlike /api/ and /datastore/). */
const CSV_PATH = '/dataset/2723cdec-a639-4b63-bded-175338c45473/resource/045b3678-e923-4002-b696-300955bc6d06/download/buildingpermits30.csv';

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ') : typeof v === 'number' ? String(v) : undefined);
const num = (v: unknown) => {
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(/[$,]/g, '')) : NaN;
    return Number.isFinite(n) ? n : undefined;
};

/** "11/13/2026 12:00:00 AM" → "2026-11-13". */
function usDate(v: unknown): string | undefined {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(str(v) ?? '');
    const [, month = '', day = '', year = ''] = m ?? [];
    return m ? `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}` : undefined;
}

/** "100  SKYWAY DR  , SAN JOSE CA 95111-0000" → street and ZIP. */
function location(v: unknown): { address?: string; zip?: string } {
    const [street, rest] = (str(v) ?? '').split(',');
    const address = street?.trim();
    return { address: address && /[a-z]/i.test(address) && !/^0 /.test(address) ? address : undefined, zip: /\b(\d{5})(?:-\d{4})?\b/.exec(rest ?? '')?.[1] };
}

/** The public dataset page (records have no per-permit page that robots.txt allows); the permit number is the anchor. */
function recordUrl(baseUrl: string, permitNumber: string): string {
    return `${new URL('/dataset/last-30-days-building-permits', baseUrl).href}#${encodeURIComponent(permitNumber)}`;
}

export function normalizeSanJosePermit(raw: Record<string, unknown>, baseUrl = BASE_URL): NormalizedPermit | undefined {
    const permitNumber = str(raw.FOLDERNUMBER);
    if (!permitNumber) return undefined;
    const project = str(raw.FOLDERNAME);
    // WORKDESCRIPTION is the permit's work category ("Tenant Improvement", "New Construction"), not project text.
    const work = str(raw.SUBTYPEDESCRIPTION);
    const issuedDate = usDate(raw.ISSUEDATE);
    return {
        sourceId: SAN_JOSE_SOURCE.id,
        permitNumber,
        permitType: [str(raw.FOLDERDESC), str(raw.WORKDESCRIPTION)].filter(Boolean).join(' — ') || undefined,
        description: [project?.toLowerCase(), work?.toLowerCase()].filter(Boolean).join(': '),
        // The dataset only holds permits issued in the last 30 days.
        status: 'issued',
        stage: 'issued',
        issuedDate,
        statusDate: issuedDate,
        estimatedCost: num(raw.PERMITVALUATION) || undefined,
        proposedUnits: num(raw.DWELLINGUNITS) || undefined,
        ...location(raw.gx_location),
        city: SAN_JOSE_SOURCE.city,
        county: SAN_JOSE_SOURCE.county,
        parcel: str(raw.ASSESSORS_PARCEL_NUMBER),
        sourceUrl: recordUrl(baseUrl, permitNumber),
    };
}

/** Minimal RFC 4180 CSV parser (quoted fields, escaped quotes, CRLF). */
export function parseCsv(text: string): Record<string, string>[] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c === '"' && text[i + 1] === '"') (field += '"'), i++;
            else if (c === '"') quoted = false;
            else field += c;
        } else if (c === '"') quoted = true;
        else if (c === ',') row.push(field), (field = '');
        else if (c === '\n' || c === '\r') {
            if (c === '\r' && text[i + 1] === '\n') i++;
            row.push(field), (field = '');
            if (row.some((f) => f !== '')) rows.push(row);
            row = [];
        } else field += c;
    }
    row.push(field);
    if (row.some((f) => f !== '')) rows.push(row);
    const [header = [], ...data] = rows;
    const keys = header.map((h) => h.replace(/^\uFEFF/, '').trim());
    return data.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? ''])));
}

/** Downloads the CSV file (the CKAN /api/ path is disallowed by the portal's robots.txt; the file link is not). */
async function fetchCsv(ctx: SourceContext): Promise<Record<string, string>[]> {
    const url = new URL(CSV_PATH, ctx.baseUrl ?? BASE_URL).href;
    const policy = await fetchRobotsPolicy(url, { userAgent: ctx.userAgent, robotsToken: ctx.robotsToken });
    if (policy.status === 'unavailable') throw new SourceAccessError(`${policy.reason}; not downloading ${url}.`);
    if (!policy.isAllowed(url)) throw new SourceAccessError(`robots.txt disallows ${url}; not downloading it.`);
    const response = await fetch(url, { headers: { 'user-agent': ctx.userAgent, accept: 'text/csv' }, signal: AbortSignal.timeout(120_000) });
    if (response.status === 401 || response.status === 403) throw new SourceAccessError(`HTTP ${response.status} from ${url}; access denied.`);
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
    const rows = parseCsv(await response.text());
    const [first] = rows;
    if (first) {
        const missing = REQUIRED.filter((f) => !(f in first));
        if (missing.length) throw new SchemaError(`San José permits CSV: column(s) ${missing.join(', ')} not found. Columns: ${Object.keys(first).join(', ')}`);
    }
    // Keep only the public permit columns; applicant/owner/contractor columns (personal names) are dropped here.
    return rows.map((r) => Object.fromEntries(FIELDS.map((f) => [f, r[f] ?? ''])));
}

export const SAN_JOSE_SOURCE: PermitSource = {
    id: 'san-jose',
    name: 'City of San José Building Permits, last 30 days (San José Open Data)',
    city: 'San Jose',
    county: 'Santa Clara',
    datasetUrl: `${BASE_URL}/dataset/last-30-days-building-permits`,
    publishesContacts: false,

    normalize: (raw, ctx) => normalizeSanJosePermit(raw, ctx.baseUrl ?? BASE_URL),

    async fetchPermits(ctx, { since, maxRows }) {
        const base = ctx.baseUrl ?? BASE_URL;
        const sinceDay = since.toISOString().slice(0, 10);
        return (await fetchCsv(ctx))
            .slice(0, maxRows)
            .map((r) => normalizeSanJosePermit(r, base))
            .filter((p): p is NormalizedPermit => !!p && (!p.issuedDate || p.issuedDate >= sinceDay));
    },

    async probe(ctx) {
        const [first] = await fetchCsv(ctx);
        return [{ dataset: RESOURCE, columns: first ? Object.keys(first) : [...FIELDS] }];
    },
};
