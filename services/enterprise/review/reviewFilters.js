import Job from '../../../models/enterprise/job/job.js';
import ApiError from '../../../util/ApiError.js';
import Company from '../../../models/enterprise/company/company.js';

const latest = { createdAt: -1, _id: -1 };
const sorts = {
    latest,
    oldest: { createdAt: 1, _id: 1 },
    highest: { rating: -1, ...latest },
    lowest: { rating: 1, ...latest },
};

export function searchName(search) {
    if (typeof search !== 'string' || search.length > 100) throw new ApiError(400, 'Invalid company search.');
    return { $regex: search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
}

export async function filterReviews({ rating, salaryRange, search, industry, sort = 'latest' }, scope) {
    if (typeof sort !== 'string' || !Object.hasOwn(sorts, sort)) throw new ApiError(400, 'Invalid sorting option.');
    const match = { ...scope };
    if (rating !== undefined) {
        if (typeof rating !== 'string' || !/^[1-5]$/.test(rating)) throw new ApiError(400, 'Invalid rating.');
        match.rating = Number(rating);
    }
    if (salaryRange !== undefined) {
        if (typeof salaryRange !== 'string' || !salaryRange.trim() || salaryRange.length > 60) {
            throw new ApiError(400, 'Invalid salary range.');
        }
        match.salaryRange = salaryRange;
    }
    if (search !== undefined) {
        const companyFilter = { name: searchName(search) };
        if (scope.company) companyFilter._id = scope.company;
        match.company = { $in: await Company.distinct('_id', companyFilter) };
    }
    if (industry !== undefined) {
        if (typeof industry !== 'string' || !Job.schema.path('industry').enumValues.includes(industry)) {
            throw new ApiError(400, 'Invalid industry.');
        }
        const query = { industry };
        if (match.company) query.company = match.company;
        match.company = { $in: await Job.distinct('company', query) };
    }
    return { match, order: sorts[sort] };
}
