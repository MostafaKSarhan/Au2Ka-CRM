import { FastifyRequest, FastifyReply } from 'fastify';
import { prisma } from '../../config/db';
import { AppError } from '../../utils/appError';
import { z } from 'zod';

const createCustomerSchema = z.object({
  fullName: z.string().trim().min(2, 'Full name must be at least 2 characters'),
  mobileNumber: z.string().trim().min(5, 'Mobile number must be at least 5 characters'),
  notes: z.string().optional(),
});

/**
 * سقف القائمة الموجزة. ورشةٌ بمئتي عميل تملأ قائمةً منسدلة في عشرة
 * كيلوبايت، وعشرة آلاف عميل لا يصح أن يُحمَّلوا دفعةً في متصفح. وحين
 * يُبلغ السقف يُقال ذلك في الرد بدل أن تُبتر القائمة صامتةً — وهو
 * العطب نفسه الذي أخفى تسعين عميلًا من مئة وتسعين.
 */
const OPTIONS_CAP = 5000;

export class CustomersController {
  /**
   * قائمة موجزة لملء القوائم المنسدلة: الاسم والجوال والسيارات فقط.
   *
   * كانت الشاشات تستعمل `GET /customers` لهذا، وهو مسار مُصفّح يقصّ عند
   * مئة صفّ مهما طُلب. فكانت الورشة ذات المئة والتسعين عميلًا ترى مئةً
   * منهم في كل قائمة — في المواعيد والاشتراكات والإحالات وكروت الصيانة
   * — ولا يظهر الباقون أبدًا، بلا رسالة ولا أثر.
   */
  static async options(request: FastifyRequest, reply: FastifyReply) {
    const customers = await prisma.customer.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        fullName: true,
        mobileNumber: true,
        vehicles: {
          where: { deletedAt: null },
          select: { id: true, brand: true, model: true, plateNumber: true },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: { fullName: 'asc' },
      take: OPTIONS_CAP + 1,
    });

    const truncated = customers.length > OPTIONS_CAP;

    return reply.send({
      customers: truncated ? customers.slice(0, OPTIONS_CAP) : customers,
      total: truncated ? OPTIONS_CAP : customers.length,
      truncated,
    });
  }

  static async list(request: FastifyRequest, reply: FastifyReply) {
    const query = request.query as any;
    const search = query.search || '';

    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.max(1, Math.min(100, Number(query.limit || 20)));
    const skip = (page - 1) * limit;

    const whereClause = {
      deletedAt: null,
      OR: [
        { fullName: { contains: search } },
        { mobileNumber: { contains: search } },
      ],
    };

    const [total, customers] = await Promise.all([
      prisma.customer.count({ where: whereClause }),
      prisma.customer.findMany({
        where: whereClause,
        include: {
          vehicles: {
            where: { deletedAt: null }
          },
          // M1 — drives the "subscriber" badge in the customers list. Only the
          // term actually in force today counts: a renewal booked ahead of time
          // is ACTIVE but has not started, and must not be shown as coverage.
          subscriptions: {
            where: {
              deletedAt: null,
              status: 'ACTIVE',
              startDate: { lte: new Date() },
              endDate: { gte: new Date() },
            },
            select: {
              id: true,
              subscriptionNumber: true,
              endDate: true,
              freeVisitsTotal: true,
              freeVisitsUsed: true,
              discountPercent: true,
              plan: { select: { nameAr: true, nameEn: true } },
            },
            orderBy: { endDate: 'desc' },
          },
        },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return reply.send({
      customers,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      }
    });
  }

  static async get(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };

    const customer = await prisma.customer.findFirst({
      where: { id, deletedAt: null },
      include: {
        vehicles: {
          where: { deletedAt: null }
        },
        jobCards: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' }
        },
        subscriptions: {
          where: { deletedAt: null },
          include: { plan: { select: { nameAr: true, nameEn: true } } },
          orderBy: { endDate: 'desc' },
        }
      }
    });

    if (!customer) {
      throw new AppError('Customer not found', 404);
    }

    return reply.send({ customer });
  }

  static async create(request: FastifyRequest, reply: FastifyReply) {
    const parseResult = createCustomerSchema.safeParse(request.body);
    if (!parseResult.success) {
      const errorMsg = parseResult.error.errors.map(e => e.message).join(', ');
      throw new AppError(errorMsg, 400);
    }

    const customer = await prisma.customer.create({
      data: parseResult.data,
    });

    return reply.status(201).send({
      message: 'Customer created successfully',
      customer,
    });
  }

  static async update(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };
    const parseResult = createCustomerSchema.safeParse(request.body);
    if (!parseResult.success) {
      const errorMsg = parseResult.error.errors.map(e => e.message).join(', ');
      throw new AppError(errorMsg, 400);
    }

    const customerExists = await prisma.customer.findFirst({
      where: { id, deletedAt: null },
    });

    if (!customerExists) {
      throw new AppError('Customer not found', 404);
    }

    const customer = await prisma.customer.update({
      where: { id },
      data: parseResult.data,
    });

    return reply.send({
      message: 'Customer updated successfully',
      customer,
    });
  }

  static async delete(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id: string };

    const customerExists = await prisma.customer.findFirst({
      where: { id, deletedAt: null },
    });

    if (!customerExists) {
      throw new AppError('Customer not found', 404);
    }

    await prisma.customer.update({
      where: { id },
      data: { deletedAt: new Date() },
    });

    return reply.send({ message: 'Customer soft deleted successfully' });
  }
}
