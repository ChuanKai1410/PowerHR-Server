import CompanyReview from './companyReview.js';

// Generate a read-only snapshot from the same approved records as the HR feed.
// Month boundaries use Malaysia local time, including months with zero reviews.
const timezone = 'Asia/Kuala_Lumpur';
function monthStart(year, month) {
    return new Date(Date.UTC(year, month, 1, -8));
}

export async function aggregateReviewPeriod(company, months, generatedAt = new Date()) {
    if (![1, 3, 6, 12].includes(months)) throw new RangeError('Invalid reporting period.');
    const local = new Date(generatedAt.getTime() + 8 * 3600000);
    const year = local.getUTCFullYear();
    const first = local.getUTCMonth() + 1 - months;
    const start = monthStart(year, first);
    const [data] = await CompanyReview.aggregate([
        { $match: { company, reviewStatus: 'approved', createdAt: { $gte: start, $lte: generatedAt } } },
        {
            $facet: {
                summary: [
                    {
                        $group: {
                            _id: null,
                            totalReviews: { $sum: 1 },
                            averageRating: { $avg: '$rating' },
                            averageWorkCultureRating: { $avg: '$workCultureRating' },
                            averageSalaryRating: { $avg: '$salaryRating' },
                            averageWorkLifeBalanceRating: { $avg: '$workLifeBalanceRating' },
                            averageManagementRating: { $avg: '$managementRating' },
                            averageCareerGrowthRating: { $avg: '$careerGrowthRating' },
                        },
                    },
                    { $project: { _id: 0 } },
                ],
                distribution: [{ $group: { _id: '$rating', count: { $sum: 1 } } }],
                monthly: [
                    {
                        $group: {
                            _id: { $dateToString: { format: '%Y-%m', date: '$createdAt', timezone } },
                            count: { $sum: 1 },
                        },
                    },
                ],
            },
        },
    ]);
    const monthly = Array.from({ length: months }, (_, index) => {
        const month = new Date(Date.UTC(year, first + index, 1)).toISOString().slice(0, 7);
        return { month, count: data.monthly.find((row) => row._id === month)?.count ?? 0 };
    });
    const distribution = [5, 4, 3, 2, 1].map((stars) => ({
        stars,
        count: data.distribution.find((row) => row._id === stars)?.count ?? 0,
    }));
    const sentiment = { positive: 0, neutral: 0, negative: 0 };
    for (const { stars, count } of distribution) {
        sentiment[stars >= 4 ? 'positive' : stars === 3 ? 'neutral' : 'negative'] += count;
    }
    return { generatedAt, start, monthly, distribution, sentiment, ...(data.summary[0] ?? { totalReviews: 0 }) };
}
