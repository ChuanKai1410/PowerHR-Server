import { requireHiringRole } from '../../util/companyScopeGuards.js';
import EnterpriseFacade from '../../services/enterprise/enterpriseFacade.js';
import ApiError from '../../util/ApiError.js';
import { applicantGuard } from '../../util/rbacGuards.js';

export default async function companyReviewRoutes(fastify) {
    const facade = new EnterpriseFacade();
    const hr = { preHandler: requireHiringRole() };
    const applicant = { preHandler: applicantGuard };
    fastify.addHook('onRequest', fastify.requireUser);
    fastify.setErrorHandler((error, request, reply) => {
        if (error instanceof ApiError) return reply.code(error.statusCode).send({ error: error.message });
        if (error.statusCode >= 400 && error.statusCode < 500) {
            return reply.code(error.statusCode).send({ error: 'Invalid review request.' });
        }
        request.log.error({ requestId: request.id, errorType: error.name }, 'Review operation failed');
        return reply.code(500).send({ error: 'Review service unavailable. Please try again.' });
    });

    fastify.get('/hr/analytics', hr, (request, reply) => {
        reply.header('Cache-Control', 'private, no-store');
        return facade.generateReviewAnalyticsReport(request.principal.company, request.query);
    });
    fastify.get('/hr', hr, (request) =>
        facade.viewCompanyReview({ ...request.query, companyId: String(request.principal.company) }),
    );
    fastify.post('/hr/:reviewId/responses', hr, async (request, reply) => {
        const response = await facade.manageReviewResponse(request.principal, request.params.reviewId, request.body);
        return reply.code(201).send(response);
    });

    fastify.get('/companies', applicant, (request) => facade.findReviewCompanies(request.principal._id, request.query));
    fastify.post('/', applicant, async (request, reply) => {
        const review = await facade.submitCompanyReview(request.principal._id, request.body);
        return reply.code(201).send(review);
    });
    fastify.get('/', applicant, (request) => facade.viewCompanyReview(request.query));
}
