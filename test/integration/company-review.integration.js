import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import Fastify from 'fastify';
import jwtPlugin from '../../plugins/jwt.js';
import authPlugin from '../../plugins/auth.js';
import routes from '../../routes/reviews/index.js';
import CompanyReview from '../../models/enterprise/review/companyReview.js';
import ReviewResponse from '../../models/enterprise/review/reviewResponse.js';
import { aggregateReviewPeriod } from '../../models/enterprise/review/reviewAnalyticsReport.js';
import { fixtureDatabase, seedLoginAccounts } from '../fixtures/login-accounts.js';

let app, db, accounts, companies;
beforeAll(async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('JWT_SECRET', randomBytes(32).toString('hex'));
    db = await MongoMemoryServer.create({
        instance: {
            dbName: fixtureDatabase,
            ip: '127.0.0.1',
            args: process.platform === 'win32' ? [] : ['--nounixsocket'],
        },
    });
    await mongoose.connect(db.getUri(), { dbName: fixtureDatabase });
    ({ accounts, companies } = await seedLoginAccounts());
    app = Fastify();
    await app.register(jwtPlugin);
    await app.register(authPlugin);
    await app.register(routes, { prefix: '/reviews' });
    await app.ready();
});
beforeEach(async () => {
    await Promise.all([CompanyReview.deleteMany({}), ReviewResponse.deleteMany({})]);
});
afterAll(async () => {
    await app?.close();
    await mongoose.disconnect();
    await db?.stop();
    vi.unstubAllEnvs();
});

function call(name, path = '', payload) {
    const headers = {};
    if (name) headers.authorization = 'Bearer ' + app.jwt.sign({ id: String(accounts[name]._id), type: 'access' });
    return app.inject({ method: payload ? 'POST' : 'GET', url: '/reviews' + path, headers, payload });
}
function record(company = 0, fields = {}) {
    return CompanyReview.create({
        company: companies[company]._id,
        applicant: accounts.applicant._id,
        reviewTitle: 'Friendly team',
        reviewContent: 'Weekly mentoring sessions',
        rating: 5,
        workCultureRating: 5,
        careerGrowthRating: 4,
        managementRating: 4,
        reviewStatus: 'approved',
        ...fields,
    });
}

describe('UCP47 and UCP49 • viewing and filtering', () => {
    it('requires a valid active applicant session', async () => {
        for (const [name, status] of [
            [null, 401],
            ['inactive', 401],
            ['hr', 403],
            ['company-admin', 403],
        ]) {
            expect((await call(name)).statusCode).toBe(status);
        }
    });
    it('TC020_02 excludes unapproved records even from totals and filter options', async () => {
        await record(0, { reviewStatus: 'pending', salaryRange: 'hidden' });
        expect((await call('applicant')).json()).toMatchObject({
            items: [],
            total: 0,
            averageRating: null,
            salaryRanges: [],
        });
    });
    it('TC020_01 returns structured scores, scoped totals and no author fields', async () => {
        await record();
        await record(1, { rating: 3 });
        const result = await call('applicant');
        expect(result.statusCode).toBe(200);
        expect(result.json()).toMatchObject({ total: 2, averageRating: 4 });
        const scoped = (await call('applicant', '?companyId=' + companies[0]._id)).json();
        expect(scoped).toMatchObject({
            total: 1,
            items: [{ managementRating: 4, company: { name: companies[0].name } }],
        });
        for (const value of [String(accounts.applicant._id), 'applicant', 'email', 'respondedBy'])
            expect(result.body).not.toContain(value);
    });
    it('TC022 applies all criteria and distinguishes no matches', async () => {
        await record(0, { salaryRange: 'A' });
        await record(1, { salaryRange: 'B', rating: 2 });
        const feed = async (query) => (await call('applicant', '?' + query)).json();
        expect((await feed('rating=5&salaryRange=A&search=company%20a&sort=latest')).total).toBe(1);
        expect((await feed('rating=1')).total).toBe(0);
        expect((await feed('sort=lowest')).items.map((item) => item.rating)).toEqual([2, 5]);
        expect((await feed('search=.*')).total).toBe(0);
        expect((await feed('sort=highest')).items[0].rating).toBe(5);
    });
    it('rejects invalid criteria', async () => {
        for (const q of ['page=-1', 'sort=bad', 'companyId=1', 'rating=6', 'rating=1&rating=2']) {
            expect((await call('applicant', '?' + q)).statusCode).toBe(400);
        }
    });
});
describe('UCP50 • official responses', () => {
    it('TC023_01 publishes separate replies without disclosing the employee ID', async () => {
        const review = await record();
        for (const responseContent of ['Thank you', 'Follow-up']) {
            const result = await call('hr', '/hr/' + review.id + '/responses', { responseContent });
            expect(result.statusCode).toBe(201);
        }
        const response = await call('applicant');
        expect(response.json().items[0].responses.map((r) => r.responseContent)).toEqual(['Thank you', 'Follow-up']);
        expect(response.body).not.toContain(String(accounts.hr._id));
    });
    it('TC023_02 rejects blank responses and client-supplied authors', async () => {
        const review = await record();
        for (const payload of [{ responseContent: '  ' }, { responseContent: 'ok', respondedBy: accounts.hr.id }]) {
            expect((await call('hr', '/hr/' + review.id + '/responses', payload)).statusCode).toBe(400);
        }
        expect(await ReviewResponse.countDocuments()).toBe(0);
    });
    it('restricts reads and replies to the authenticated HR company', async () => {
        const review = await record(1);
        expect((await call('hr', '/hr?companyId=' + companies[1]._id)).json().total).toBe(0);
        for (const [name, status] of [
            ['hr', 404],
            ['applicant', 403],
            ['company-admin', 403],
            ['sysadmin', 403],
        ]) {
            expect((await call(name, '/hr/' + review.id + '/responses', { responseContent: 'Hello' })).statusCode).toBe(
                status,
            );
        }
        expect(await ReviewResponse.countDocuments()).toBe(0);
    });
});

describe('UCP48 • company selection', () => {
    it('finds companies with no reviews and omits private contact data', async () => {
        const result = await call('applicant', '/companies?search=company%20b');
        expect(result.json()).toEqual({ items: [{ _id: companies[1].id, name: companies[1].name }], hasMore: false });
        expect((await call('hr', '/companies')).statusCode).toBe(403);
    });
});

describe('UCP51 • report calculations', () => {
    const generatedAt = new Date('2026-03-16T10:00:00Z');
    it('counts six local months, including zero months, across a year boundary', async () => {
        const entries = [
            ['2025-09-30T15:59:59Z', 1], // Outside October in Malaysia
            ['2025-09-30T16:00:00Z', 5],
            ['2026-03-10T10:00:00Z', 3],
            ['2026-03-20T10:00:00Z', 2], // After the report date
        ];
        for (const [date, rating] of entries) {
            await record(0, { applicant: new mongoose.Types.ObjectId(), createdAt: new Date(date), rating });
        }
        await record(1, { createdAt: generatedAt });
        await record(0, { reviewStatus: 'pending', createdAt: generatedAt });
        const result = await aggregateReviewPeriod(companies[0]._id, 6, generatedAt);
        expect(result).toMatchObject({
            totalReviews: 2,
            averageRating: 4,
            averageManagementRating: 4,
            averageWorkCultureRating: 5,
            averageCareerGrowthRating: 4,
        });
        expect(result.monthly[0].month).toBe('2025-10');
        expect(result.monthly.map((row) => row.count)).toEqual([1, 0, 0, 0, 0, 1]);
        expect(result.distribution.map((row) => row.count)).toEqual([1, 0, 1, 0, 0]);
    });
    it('returns zero without fabricating averages and rejects unknown periods', async () => {
        const empty = await aggregateReviewPeriod(companies[0]._id, 6, generatedAt);
        expect(empty.totalReviews).toBe(0);
        expect(empty.averageRating).toBeUndefined();
        await expect(aggregateReviewPeriod(companies[0]._id, 0, generatedAt)).rejects.toThrow(
            'Invalid reporting period',
        );
    });
});
