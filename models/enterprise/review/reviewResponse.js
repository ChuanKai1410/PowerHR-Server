import mongoose, { Schema } from 'mongoose';

const reviewResponseSchema = new Schema(
    {
        review: { type: Schema.Types.ObjectId, ref: 'CompanyReview', required: true, immutable: true },
        respondedBy: { type: Schema.Types.ObjectId, ref: 'Employee', required: true, immutable: true, select: false },
        responseContent: { type: String, required: true, trim: true, maxlength: 2000 },
    },
    { timestamps: true },
);

reviewResponseSchema.index({ review: 1, createdAt: 1, _id: 1 });
export default mongoose.model('ReviewResponse', reviewResponseSchema);
