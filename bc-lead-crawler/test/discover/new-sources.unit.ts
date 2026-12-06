import { describe, expect, test } from 'vitest';

import { normalizeSanJosePermit } from '../../src/discover/sources/sanjose.js';
import { sfStage } from '../../src/discover/sources/sf.js';

describe('permit stages from other jurisdictions (Sonoma County)', () => {
    test.each([
        ['Plan Check Comments Sent', 'pre_construction'],
        ['Ready for Plan Check', 'pre_construction'],
        ['Resubmittal Requested', 'pre_construction'],
        ['Application Accepted/In Review', 'pre_construction'],
        ['Pre-Issue/Payment Due', 'pre_construction'],
        ['Plan Check Approved', 'pre_construction'],
        ['Issued', 'issued'],
        ['Finaled', 'inactive'],
        ['Plan Check Expired', 'inactive'],
        ['Canceled', 'inactive'],
        ['On Hold', 'stalled'],
    ])('%s → %s', (status, stage) => {
        expect(sfStage(status)).toBe(stage);
    });

    test('San Francisco statuses are unchanged', () => {
        expect(sfStage('filed')).toBe('pre_construction');
        expect(sfStage('issued')).toBe('issued');
        expect(sfStage('complete')).toBe('inactive');
    });
});

describe('San José building permits (CKAN)', () => {
    const raw = {
        _id: 7,
        Status: '30',
        gx_location: '100  SKYWAY DR  , SAN JOSE CA 95111-0000',
        ASSESSORS_PARCEL_NUMBER: '68405023',
        APPLICANT: 'ACME BUILDERS INC  Jane Person',
        OWNERNAME: 'SMITH JOHN AND MARY',
        CONTRACTOR: 'ACME BUILDERS INC  Jane Person',
        FOLDERNUMBER: '2026-144624-CI',
        FOLDERDESC: 'Commercial/Industrial',
        FOLDERNAME: 'NEW RESTROOMS AND PATIO',
        SUBTYPEDESCRIPTION: 'Retail',
        WORKDESCRIPTION: 'Tenant Improvement',
        ISSUEDATE: '11/13/2026 12:00:00 AM',
        DWELLINGUNITS: '0',
        PERMITVALUATION: '466000',
    };

    test('normalizes a permit without any person names', () => {
        const p = normalizeSanJosePermit(raw)!;
        expect(p).toMatchObject({
            sourceId: 'san-jose',
            permitNumber: '2026-144624-CI',
            permitType: 'Commercial/Industrial — Tenant Improvement',
            stage: 'issued',
            issuedDate: '2026-11-13',
            estimatedCost: 466_000,
            address: '100 SKYWAY DR',
            city: 'San Jose',
            county: 'Santa Clara',
            zip: '95111',
            parcel: '68405023',
        });
        expect(p.description).toMatch(/new restrooms and patio/i);
        // The work category is a permit type, not project text: "Tenant Improvement" on an HVAC or sign permit must not read as a remodel.
        expect(p.description).not.toMatch(/tenant improvement/i);
        expect(JSON.stringify(p)).not.toMatch(/Jane|Person|SMITH|JOHN|MARY|ACME/);
    });

    test('rows without a permit number are skipped', () => {
        expect(normalizeSanJosePermit({ ...raw, FOLDERNUMBER: '' })).toBeUndefined();
    });
});

describe('CSV parsing for file downloads', () => {
    test('handles quotes, commas, escaped quotes and CRLF', async () => {
        const { parseCsv } = await import('../../src/discover/sources/sanjose.js');
        const rows = parseCsv('﻿A,B,C\r\n1,"x, y","say ""hi"""\r\n2,,\r\n');
        expect(rows).toEqual([
            { A: '1', B: 'x, y', C: 'say "hi"' },
            { A: '2', B: '', C: '' },
        ]);
    });
});
