import mongoose, { Schema } from 'mongoose';

const score = { type: Number, min: 1, max: 5, required: true, validate: Number.isInteger };
const companyReviewSchema = new Schema(
    {
        company: { type: Schema.Types.ObjectId, ref: 'Company', required: true, immutable: true },
        applicant: { type: Schema.Types.ObjectId, ref: 'Applicant', required: true, immutable: true, select: false },
        reviewStatus: { type: String, required: true, enum: ['approved', 'pending', 'rejected'] },
        reviewTitle: { type: String, required: true, trim: true, maxlength: 140 },
        reviewContent: { type: String, required: true, trim: true, maxlength: 4000 },
        salaryRange: { type: String, trim: true, maxlength: 60 },
        slot: { type: Number, enum: [1, 2, 3], immutable: true, select: false },
        jobTitle: { type: String, trim: true, maxlength: 100 },
        employmentType: { type: String, trim: true, maxlength: 30 },
        salaryRating: score,
        workLifeBalanceRating: score,
        rating: score,
        workCultureRating: score,
        careerGrowthRating: score,
        managementRating: score,
    },
    { timestamps: true },
);

companyReviewSchema.index(
    { applicant: 1, company: 1, slot: 1 },
    {
        unique: true,
        partialFilterExpression: { slot: { $exists: true } },
        name: 'unique_applicant_company_review_slot',
    },
);
companyReviewSchema.index({ company: 1, reviewStatus: 1, createdAt: -1, _id: -1 });
companyReviewSchema.index({ reviewStatus: 1, createdAt: -1, _id: -1 });
export default mongoose.model('CompanyReview', companyReviewSchema);
