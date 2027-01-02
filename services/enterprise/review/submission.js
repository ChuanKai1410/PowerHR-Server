import { Application, Posting, Job } from '../../../models/enterprise/job/index.js';
import CompanyReview from '../../../models/enterprise/review/companyReview.js';
import ApiError from '../../../util/ApiError.js';

const limit = 3;
const scores = [
    'rating',
    'workCultureRating',
    'managementRating',
    'careerGrowthRating',
    'salaryRating',
    'workLifeBalanceRating',
];
const textLimits = { reviewTitle: 140, reviewContent: 4000, salaryRange: 60, jobTitle: 100, employmentType: 30 };
const fields = new Set(['companyId', ...scores, ...Object.keys(textLimits)]);

export function validateReview(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => !fields.has(k))) {
        throw new ApiError(400, 'Invalid review fields.');
    }
    const data = {};
    for (const key of scores) {
        const value = body[key];
        if (!Number.isInteger(value) || value < 1 || value > 5)
            throw new ApiError(400, 'Rate every category and overall experience from 1 to 5.');
        data[key] = value;
    }
    for (const [key, max] of Object.entries(textLimits)) {
        const value = body[key];
        if (value === undefined && !['reviewTitle', 'reviewContent'].includes(key)) continue;
        if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
            throw new ApiError(400, 'Check the title, comment and optional details.');
        data[key] = value.trim();
    }
    if (data.employmentType && !Job.schema.path('employmentType').enumValues.includes(data.employmentType)) {
        throw new ApiError(400, 'Invalid employment type.');
    }
    return data;
}

// Resolve the company from the accepted application, never from a client-supplied employment claim.
export async function acceptedCompanies(applicant) {
    const postings = await Application.distinct('posting', { applicant, 'status.statusType': 'Accepted' });
    const jobs = await Posting.distinct('job', { _id: { $in: postings } });
    return Job.distinct('company', { _id: { $in: jobs } });
}

export async function remainingReviews(applicant, company) {
    return Math.max(0, limit - (await CompanyReview.countDocuments({ applicant, company })));
}

let indexReady;
export async function publishReview(applicant, company, data) {
    // Fail closed if the database cannot enforce the unique slot index, even with autoIndex disabled.
    indexReady ??= CompanyReview.createIndexes().catch((error) => {
        indexReady = undefined;
        throw error;
    });
    await indexReady;
    const existing = await CompanyReview.find({ applicant, company }).select('+slot').limit(limit).lean();
    const occupied = new Set(existing.map((row) => row.slot));
    // Reserve quota for pre-index reviews without changing their documents.
    let legacy = existing.filter((row) => !row.slot).length;
    for (let slot = 1; slot <= limit; slot++) {
        if (occupied.has(slot)) continue;
        if (legacy > 0) {
            legacy--;
            continue;
        }
        try {
            const saved = await CompanyReview.create({ ...data, applicant, company, slot, reviewStatus: 'approved' });
            return { _id: saved._id, createdAt: saved.createdAt };
        } catch (error) {
            if (error.code !== 11000 || !error.keyPattern?.slot) throw error;
            // Another request won this slot. Try only the remaining slots.
        }
    }
    throw new ApiError(409, 'You have reached the limit of three reviews for this company.');
}
