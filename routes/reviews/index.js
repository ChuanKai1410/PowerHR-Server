import EnterpriseFacade from '../../services/enterprise/enterpriseFacade.js';
import ApiError from '../../util/ApiError.js';
import { applicantGuard } from '../../util/rbacGuards.js';

export default async function companyReviewRoutes(fastify) {
    const facade = new EnterpriseFacade();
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

    fastify.get('/', applicant, (request) => facade.viewCompanyReview(request.query));
}
