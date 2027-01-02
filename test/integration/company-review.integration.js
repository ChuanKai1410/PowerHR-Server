import { Application, Posting, Job } from '../../models/enterprise/job/index.js';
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
    await Promise.all([CompanyReview, ReviewResponse, Job, Posting, Application].map((model) => model.deleteMany({})));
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
        salaryRating: 4,
        workLifeBalanceRating: 3,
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

async function hire(index = 0, applicant = 'applicant', statusType = 'Accepted', industry = 'technical') {
    const job = await Job.create({
        title: 'Engineer',
        company: companies[index]._id,
        employmentType: 'full-time',
        industry,
        environment: 'Office',
    });
    const posting = await Posting.create({
        job: job._id,
        createdBy: accounts.hr._id,
        description: 'Test posting',
        qualification: 'Diploma',
    });
    return Application.create({ applicant: accounts[applicant]._id, posting: posting._id, status: { statusType } });
}
function submission(index = 0) {
    return {
        companyId: companies[index].id,
        reviewTitle: 'Mentoring',
        reviewContent: 'Helpful colleagues',
        rating: 5,
        salaryRating: 2,
        workLifeBalanceRating: 3,
        managementRating: 4,
        careerGrowthRating: 3,
        workCultureRating: 5,
    };
}
describe('UCP48 • structured anonymous publication', () => {
    it('TC021_01 shows eligible companies, validates again and immediately publishes without identity', async () => {
        const application = await hire(1);
        const choices = await call('applicant', '/companies?search=company%20b');
        expect(choices.json()).toEqual({ items: [{ _id: companies[1].id, name: companies[1].name, remaining: 3 }] });
        const created = await call('applicant', '', submission(1));
        expect(created.statusCode).toBe(201);
        const feed = await call('other-hr', '/hr');
        expect(feed.json().items[0]).toMatchObject({ rating: 5, salaryRating: 2, workLifeBalanceRating: 3 });
        for (const result of [created, feed])
            for (const secret of ['applicant', accounts.applicant.id, 'slot', 'email', application.id])
                expect(result.body).not.toContain(secret);
        expect((await call('applicant', '/companies')).json().items[0].remaining).toBe(2);
        await Application.updateOne({ _id: application._id }, { $set: { 'status.statusType': 'Rejected' } });
        expect((await call('applicant', '', submission(1))).statusCode).toBe(403);
    });
    it('rejects unrelated, unaccepted and non-applicant submissions', async () => {
        await hire(0, 'applicant', 'Pending');
        await hire(0, 'other-applicant');
        await hire(1);
        expect((await call('applicant', '', submission())).statusCode).toBe(403);
        for (const role of ['hr', 'company-admin', 'sysadmin']) {
            expect((await call(role, '', submission())).statusCode).toBe(403);
            expect((await call(role, '/companies')).statusCode).toBe(403);
        }
        expect(await CompanyReview.countDocuments()).toBe(0);
    });
    it('TC021_02 enforces all six integer scores, nonblank text and server ownership', async () => {
        await hire();
        for (const patch of [
            { rating: null },
            { salaryRating: '5' },
            { workLifeBalanceRating: 6 },
            { careerGrowthRating: 1.5 },
            { managementRating: 0 },
            { workCultureRating: undefined },
            { reviewTitle: ' ' },
            { reviewContent: '' },
            { slot: 1 },
            { reviewStatus: 'approved' },
            { applicant: accounts.hr.id },
        ]) {
            expect((await call('applicant', '', { ...submission(), ...patch })).statusCode).toBe(400);
        }
        expect(await CompanyReview.countDocuments()).toBe(0);
    });
    it('enforces three total across jobs under contention, separately per applicant and company', async () => {
        await hire();
        await hire();
        await hire(1);
        await hire(0, 'other-applicant');
        const responses = await Promise.all(Array.from({ length: 8 }, () => call('applicant', '', submission())));
        expect(responses.map((r) => r.statusCode).sort()).toEqual([201, 201, 201, 409, 409, 409, 409, 409]);
        expect(await CompanyReview.countDocuments()).toBe(3);
        expect((await call('applicant', '', submission(1))).statusCode).toBe(201);
        expect((await call('other-applicant', '', submission())).statusCode).toBe(201);
    });
    it('counts reviews that predate the quota index', async () => {
        await hire();
        await record();
        await record();
        expect((await call('applicant', '', submission())).statusCode).toBe(201);
        expect((await call('applicant', '', submission())).statusCode).toBe(409);
    });
});

it('UCP49 intersects industry, company name and rating without duplicating reviews across jobs', async () => {
    await hire();
    await hire();
    await hire(0, 'other-applicant', 'Accepted', 'finance');
    await hire(1, 'other-applicant', 'Accepted', 'retail');
    await record();
    await record(1);
    const read = async (query) => (await call('applicant', '?' + query)).json();
    expect((await read('industry=technical&rating=5')).total).toBe(1);
    expect((await read('industry=finance&search=Company%20A')).total).toBe(1);
    expect((await read('industry=retail&search=Company%20A')).total).toBe(0);
    expect((await read('industry=retail&companyId=' + companies[0].id)).total).toBe(0);
    expect((await call('hr', '/hr?industry=retail')).json()).toMatchObject({
        industries: ['finance', 'technical'],
        total: 0,
    });
    expect((await call('applicant', '?industry=unknown')).statusCode).toBe(400);
});

describe('UCP51 • HR analytics API', () => {
    it('TC024_02 suppresses results until two approved reviews exist for this employer in the selected period', async () => {
        await record();
        await record(1);
        await record(0, { reviewStatus: 'pending' });
        await record(0, { createdAt: new Date('2000-01-01') });
        const result = await call('hr', '/hr/analytics?months=6');
        expect(result.statusCode).toBe(422);
        expect(result.json()).toEqual({ error: 'Insufficient Review Data.' });
        await record(0, { rating: 1 });
        expect((await call('hr', '/hr/analytics')).json().totalReviews).toBe(2);
    });
    it('TC024_01 derives sentiment from the overall rating only and isolates each employer', async () => {
        await hire();
        await hire(0, 'other-applicant', 'Accepted', 'finance');
        for (const rating of [1, 2, 3, 4, 5, 5]) await record(0, { rating, applicant: new mongoose.Types.ObjectId() });
        await record(1, { rating: 1 });
        const result = await call('hr', '/hr/analytics?months=6');
        expect(result.statusCode).toBe(200);
        const report = result.json();
        expect(report).toMatchObject({
            companyName: companies[0].name,
            industries: ['finance', 'technical'],
            totalReviews: 6,
            employees: 2,
            averageSalaryRating: 4,
            averageWorkLifeBalanceRating: 3,
            sentiment: { positive: 3, neutral: 1, negative: 2 },
        });
        expect(report.averageRating).toBeCloseTo(20 / 6);
        expect(report.monthly).toHaveLength(6);
        expect(report.distribution.map((d) => d.count)).toEqual([2, 1, 1, 1, 1]);
        expect(result.body).not.toContain('reviewContent');
        expect((await call('other-hr', '/hr/analytics')).statusCode).toBe(422);
    });
    it('denies non-HR roles, invalid periods and company overrides', async () => {
        for (const role of ['applicant', 'company-admin', 'sysadmin'])
            expect((await call(role, '/hr/analytics')).statusCode).toBe(403);
        for (const q of ['months=0', 'months=6&months=3', 'companyId=' + companies[1].id])
            expect((await call('hr', '/hr/analytics?' + q)).statusCode).toBe(400);
    });
});
