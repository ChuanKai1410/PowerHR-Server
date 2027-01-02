import Employee from '../../../models/users/employee.js';
import { aggregateReviewPeriod } from '../../../models/enterprise/review/reviewAnalyticsReport.js';
import Job from '../../../models/enterprise/job/job.js';
import { acceptedCompanies, remainingReviews, validateReview, publishReview } from './submission.js';
import { filterReviews, searchName } from './reviewFilters.js';
import mongoose from 'mongoose';
import ApiError from '../../../util/ApiError.js';
import Company from '../../../models/enterprise/company/company.js';
import CompanyReview from '../../../models/enterprise/review/companyReview.js';
import ReviewResponse from '../../../models/enterprise/review/reviewResponse.js';

export function requireId(value) {
    if (typeof value !== 'string' || !mongoose.isObjectIdOrHexString(value)) {
        throw new ApiError(400, 'Invalid identifier.');
    }
    return new mongoose.Types.ObjectId(value);
}

const pageSize = 10;
const publicFields =
    'company reviewTitle reviewContent salaryRange rating workCultureRating managementRating careerGrowthRating salaryRating workLifeBalanceRating jobTitle employmentType createdAt';

export default class CompanyReviewController {
    async findReviewCompanies(applicant, { search = '' }) {
        const query = { _id: { $in: await acceptedCompanies(applicant) } };
        if (search !== '') query.name = searchName(search);
        const companies = await Company.find(query)
            .select('name address.city address.state')
            .sort({ name: 1, _id: 1 })
            .lean();
        const items = await Promise.all(
            companies.map(async (company) => ({
                ...company,
                remaining: await remainingReviews(applicant, company._id),
            })),
        );
        return { items };
    }

    async submitCompanyReview(applicant, body) {
        const data = validateReview(body);
        const company = requireId(body.companyId);
        const accepted = await acceptedCompanies(applicant);
        if (!accepted.some((id) => id.equals(company)) || !(await Company.exists({ _id: company }))) {
            throw new ApiError(403, 'An accepted application at this company is required.');
        }
        return publishReview(applicant, company, data);
    }

    async generateReviewAnalyticsReport(company, query) {
        const { months = '6' } = query;
        if (Object.keys(query).some((k) => k !== 'months') || !['1', '3', '6', '12'].includes(months)) {
            throw new ApiError(400, 'Choose a period of 1, 3, 6 or 12 months.');
        }
        const employer = await Company.findById(company).select('name').lean();
        if (!employer) throw new ApiError(404, 'Company not found.');
        const report = await aggregateReviewPeriod(employer._id, Number(months));
        if (report.totalReviews < 2) throw new ApiError(422, 'Insufficient Review Data.');
        const [industries, employees] = await Promise.all([
            Job.distinct('industry', { company }),
            Employee.countDocuments({
                company,
                hireDate: { $lte: report.generatedAt },
                $or: [{ terminationDate: null }, { terminationDate: { $gt: report.generatedAt } }],
            }),
        ]);
        return {
            ...report,
            companyName: employer.name,
            industries: industries.filter(Boolean).sort(),
            employees,
            months: Number(months),
        };
    }

    async manageReviewResponse(principal, reviewId, body) {
        const review = requireId(reviewId);
        if (
            !body ||
            Object.keys(body).some((key) => key !== 'responseContent') ||
            typeof body.responseContent !== 'string' ||
            !body.responseContent.trim() ||
            body.responseContent.trim().length > 2000
        ) {
            throw new ApiError(400, 'Enter a response of 1 to 2,000 characters.');
        }
        const visible = await CompanyReview.exists({
            _id: review,
            company: principal.company,
            reviewStatus: 'approved',
        });
        if (!visible) throw new ApiError(404, 'Review not found.');
        const response = await ReviewResponse.create({
            review,
            respondedBy: principal._id,
            responseContent: body.responseContent,
        });
        return { _id: response._id, responseContent: response.responseContent, createdAt: response.createdAt };
    }

    async viewCompanyReview({ companyId, page = '1', ...filters }) {
        if (typeof page !== 'string' || !/^[1-9]\d{0,5}$/.test(page)) throw new ApiError(400, 'Invalid page.');
        const scope = { reviewStatus: 'approved' };
        let company;
        if (companyId !== undefined) {
            scope.company = requireId(companyId);
            company = await Company.findById(scope.company).select('name').lean();
            if (!company) throw new ApiError(404, 'Company not found.');
        }

        const { match, order } = await filterReviews(filters, scope);
        const [items, [stats], salaryRanges, industries] = await Promise.all([
            CompanyReview.find(match)
                .select(publicFields)
                .populate('company', 'name')
                .sort(order)
                .skip((Number(page) - 1) * pageSize)
                .limit(pageSize)
                .lean(),
            CompanyReview.aggregate([
                { $match: match },
                { $group: { _id: '$company', count: { $sum: 1 }, score: { $sum: '$rating' } } },
                { $sort: { count: -1, _id: 1 } },
                { $group: { _id: null, total: { $sum: '$count' }, sum: { $sum: '$score' }, top: { $first: '$_id' } } },
            ]),
            CompanyReview.distinct('salaryRange', scope),
            Job.distinct('industry', scope.company ? { company: scope.company } : {}),
        ]);

        const top = stats && (company || (await Company.findById(stats.top).select('name').lean()));
        const responses = await ReviewResponse.find({ review: { $in: items.map((item) => item._id) } })
            .select('review responseContent createdAt')
            .sort({ createdAt: 1, _id: 1 })
            .lean();
        const byReview = new Map(items.map((item) => [String(item._id), []]));
        for (const { review, ...response } of responses) byReview.get(String(review)).push(response);
        return {
            company,
            industries: industries.filter(Boolean).sort(),
            salaryRanges: salaryRanges.filter(Boolean).sort(),
            items: items.map((item) => ({ ...item, responses: byReview.get(String(item._id)) })),
            page: Number(page),
            pageSize,
            total: stats?.total ?? 0,
            averageRating: stats ? stats.sum / stats.total : null,
            mostReviewed: top?.name ?? null,
        };
    }
}
