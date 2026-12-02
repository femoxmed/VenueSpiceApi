import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, In, Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { UserEntity } from '../auth/entities/user.entity';
import { Role } from '../common/enums/role.enum';
import { EventEntity } from '../events/entities/event.entity';
import { TicketTypeEntity } from '../events/entities/ticket-type.entity';
import { FinancialLedgerService } from '../financial-ledger/financial-ledger.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import { OrganizationMemberEntity } from '../organizations/entities/organization-member.entity';
import { OrganizationEntity } from '../organizations/entities/organization.entity';
import { RefundRequestEntity } from '../refunds/entities/refund-request.entity';
import { TicketOrderEntity } from '../ticket-orders/entities/ticket-order.entity';
import { TicketOrderItemEntity } from '../ticket-orders/entities/ticket-order-item.entity';
import { WithdrawalRequestEntity } from './entities/withdrawal-request.entity';

type SalesUser = { id: string; email?: string; role: Role };
type PaginationQuery = { page?: string | number; pageSize?: string | number; search?: string; status?: string; eventId?: string };
type OrderPartialRefundSummary = {
	buyerRefunded: number;
	organizerNetDeducted: number;
	taxRefunded: number;
	organizerTaxRefunded: number;
	count: number;
};

type SalesLine = {
	id: string;
	kind: 'ticket' | 'merchandise';
	itemId: string;
	name: string;
	quantity: number;
	unitPrice: number;
	gross: number;
	discount: number;
	influencerCommission: number;
	venueSpiceFee: number;
	processingFee: number;
	organizerNet: number;
	currency: string;
};

@Injectable()
export class OrganizerSalesService {
	private readonly logger = new Logger(OrganizerSalesService.name);
	constructor(
		@InjectRepository(UserEntity)
		private readonly usersRepository: Repository<UserEntity>,
		@InjectRepository(OrganizationEntity)
		private readonly organizationsRepository: Repository<OrganizationEntity>,
		@InjectRepository(OrganizationMemberEntity)
		private readonly organizationMembersRepository: Repository<OrganizationMemberEntity>,
		@InjectRepository(TicketOrderEntity)
		private readonly ticketOrdersRepository: Repository<TicketOrderEntity>,
		@InjectRepository(TicketTypeEntity)
		private readonly ticketTypesRepository: Repository<TicketTypeEntity>,
		@InjectRepository(EventEntity)
		private readonly eventsRepository: Repository<EventEntity>,
		@InjectRepository(WithdrawalRequestEntity)
		private readonly withdrawalRequestsRepository: Repository<WithdrawalRequestEntity>,
		@InjectRepository(RefundRequestEntity)
		private readonly refundsRepository: Repository<RefundRequestEntity>,
		private readonly ledgerService: FinancialLedgerService,
		private readonly configService: ConfigService,
		private readonly auditService: AuditService,
		private readonly notificationsService: NotificationsService,
		private readonly platformSettingsService: PlatformSettingsService,
	) {}

	async metrics(organizationId: string, user: SalesUser, eventId?: string) {
		await this.ensureOrganizationAccess(organizationId, user);
		const [orders, balance] = await Promise.all([
			this.getOrders(organizationId, eventId),
			this.getAdjustedBalance(organizationId, eventId, { skipSales: true }),
		]);
		const partialRefunds = await this.getPartialRefundsByOrderId(orders);
		return {
			...this.salesMetrics(orders, partialRefunds),
			balance: this.pickBalanceSnapshot(balance),
		};
	}

	async itemBreakdown(organizationId: string, user: SalesUser, eventId?: string) {
		await this.ensureOrganizationAccess(organizationId, user);
		const orders = await this.getOrders(organizationId, eventId);
		const partialRefunds = await this.getPartialRefundsByOrderId(orders);
		const lines = orders
			.filter((order) => order.status === 'paid')
			.flatMap((order) => this.buildOrderLines(order, partialRefunds.get(order.id)));
		return {
			tickets: this.summarizeLines(lines.filter((line) => line.kind === 'ticket')),
			merchandise: this.summarizeLines(lines.filter((line) => line.kind === 'merchandise')),
		};
	}

	async influencerBreakdown(organizationId: string, user: SalesUser, eventId?: string) {
		await this.ensureOrganizationAccess(organizationId, user);
		const qb = this.ticketOrdersRepository.createQueryBuilder('order')
			.leftJoinAndSelect('order.referralCode', 'referralCode')
			.where('order.organizationId = :organizationId', { organizationId })
			.andWhere('order.status = :status', { status: 'paid' });
		if (eventId) {
			qb.andWhere('order.eventId = :eventId', { eventId });
		}
		const orders = await qb.orderBy('order.paidAt', 'DESC', 'NULLS LAST').addOrderBy('order.createdAt', 'DESC').getMany();
		return this.summarizeInfluencers(orders);
	}

	private accumulateOrderBreakdown(orders: TicketOrderEntity[]) {
		let grossSubtotal = 0;
		let discountAmount = 0;
		let buyerPaid = 0;
		let tax = 0;
		let organizerTax = 0;
		let stripeTax = 0;
		let venueSpiceFees = 0;
		let processingFees = 0;
		let buyerPlatformFees = 0;
		let buyerProcessingFees = 0;
		let organizerPlatformFees = 0;
		let organizerProcessingFees = 0;
		let influencerCommission = 0;
		let organizerNet = 0;
		const feePayers = new Set<TicketOrderEntity['feePayer']>();

		for (const order of orders) {
			grossSubtotal += this.feeSnapshotNumber(order, 'grossSubtotal', Number(order.subtotal || 0));
			discountAmount += this.feeSnapshotNumber(order, 'discountAmount', 0);
			buyerPaid += Number(order.total || 0);
			const orderTax = Number(order.tax || 0);
			tax += orderTax;
			if (order.taxProvider === 'organizer') organizerTax += orderTax;
			else stripeTax += orderTax;
			const platformFee = Number(order.platformFee || 0);
			const processingFee = Number(order.processingFee || 0);
			venueSpiceFees += platformFee;
			processingFees += processingFee;
			const bPlatform = this.feeSnapshotNumber(order, 'buyerPlatformFee', order.feePayer === 'buyer' ? platformFee : 0);
			const bProc = this.feeSnapshotNumber(order, 'buyerProcessingFee', order.feePayer === 'buyer' ? processingFee : 0);
			const oPlatform = this.feeSnapshotNumber(order, 'organizerPlatformFee', order.feePayer === 'organizer' ? platformFee : Math.max(0, platformFee - bPlatform));
			const oProc = this.feeSnapshotNumber(order, 'organizerProcessingFee', order.feePayer === 'organizer' ? processingFee : Math.max(0, processingFee - bProc));
			buyerPlatformFees += bPlatform;
			buyerProcessingFees += bProc;
			organizerPlatformFees += oPlatform;
			organizerProcessingFees += oProc;
			influencerCommission += this.feeSnapshotNumber(order, 'influencerCommission', 0);
			organizerNet += Number(order.organizerNet || 0);
			if (order.feePayer) feePayers.add(order.feePayer);
		}

		const feePayerMode: 'buyer' | 'organizer' | 'mixed' = feePayers.size === 0
			? 'buyer'
			: feePayers.size === 1
				? (feePayers.values().next().value === 'organizer' ? 'organizer' : feePayers.values().next().value === 'mixed' ? 'mixed' : 'buyer')
				: 'mixed';

		return {
			grossSubtotal: this.roundMoney(grossSubtotal),
			discountAmount: this.roundMoney(discountAmount),
			buyerPaid: this.roundMoney(buyerPaid),
			tax: this.roundMoney(tax),
			organizerTax: this.roundMoney(organizerTax),
			stripeTax: this.roundMoney(stripeTax),
			venueSpiceFees: this.roundMoney(venueSpiceFees),
			processingFees: this.roundMoney(processingFees),
			buyerPlatformFees: this.roundMoney(buyerPlatformFees),
			buyerProcessingFees: this.roundMoney(buyerProcessingFees),
			buyerPaidFees: this.roundMoney(buyerPlatformFees + buyerProcessingFees),
			organizerPlatformFees: this.roundMoney(organizerPlatformFees),
			organizerProcessingFees: this.roundMoney(organizerProcessingFees),
			organizerAbsorbedFees: this.roundMoney(organizerPlatformFees + organizerProcessingFees),
			influencerCommission: this.roundMoney(influencerCommission),
			organizerNet: this.roundMoney(organizerNet),
			feePayerMode,
		};
	}

	private buildSummaryFromOrders(orders: TicketOrderEntity[], partialRefunds = new Map<string, OrderPartialRefundSummary>()) {
		const paidOrders = orders.filter((order) => order.status === 'paid');
		const pendingOrders = orders.filter((order) => order.status === 'pending');
		const refundedOrders = orders.filter((order) => order.status === 'refunded');
		const completedOrders = orders.filter((order) => order.status === 'paid' || order.status === 'refunded');
		const lines = paidOrders.flatMap((order) => this.buildOrderLines(order, partialRefunds.get(order.id)));

		const active = this.accumulateOrderBreakdown(paidOrders);
		const completed = this.accumulateOrderBreakdown(completedOrders);
		const refundedFull = this.accumulateOrderBreakdown(refundedOrders);

		const partialRefundBuyerTotal = this.roundMoney(
			paidOrders.reduce((sum, order) => sum + (partialRefunds.get(order.id)?.buyerRefunded ?? 0), 0),
		);
		const partialRefundNetTotal = this.roundMoney(
			paidOrders.reduce((sum, order) => sum + (partialRefunds.get(order.id)?.organizerNetDeducted ?? 0), 0),
		);
		const partialRefundTaxTotal = this.roundMoney(
			paidOrders.reduce((sum, order) => sum + (partialRefunds.get(order.id)?.taxRefunded ?? 0), 0),
		);
		const partialRefundOrgTaxTotal = this.roundMoney(
			paidOrders.reduce((sum, order) => sum + (partialRefunds.get(order.id)?.organizerTaxRefunded ?? 0), 0),
		);

		const partialRefundedOrdersCount = paidOrders.filter((order) => (partialRefunds.get(order.id)?.count ?? 0) > 0).length;
		const totalRefundedBuyer = this.roundMoney(refundedFull.buyerPaid + partialRefundBuyerTotal);
		const totalRefundedNet = this.roundMoney(refundedFull.organizerNet + partialRefundNetTotal);
		const refundedTax = this.roundMoney(refundedFull.tax + partialRefundTaxTotal);
		const organizerNet = this.roundMoney(Math.max(0, active.organizerNet - partialRefundNetTotal));
		const organizerTax = this.roundMoney(Math.max(0, active.organizerTax - partialRefundOrgTaxTotal));
		const tax = this.roundMoney(Math.max(0, completed.tax - refundedTax));
		const stripeTax = this.roundMoney(Math.max(0, tax - organizerTax));
		const netBuyerPaid = this.roundMoney(Math.max(0, completed.buyerPaid - totalRefundedBuyer));

		return {
			currency: paidOrders[0]?.currency || orders[0]?.currency || 'USD',
			summary: {
				grossSales: active.grossSubtotal,
				grossBeforeRefunds: completed.grossSubtotal,
				buyerPaid: active.buyerPaid,
				totalBuyerPaid: completed.buyerPaid,
				netBuyerPaid,
				tax,
				taxBeforeRefunds: completed.tax,
				refundedTax,
				organizerTax,
				stripeTax,
				discounts: active.discountAmount,
				discountsBeforeRefunds: completed.discountAmount,
				venueSpiceFees: active.venueSpiceFees,
				processingFees: active.processingFees,
				buyerPlatformFees: active.buyerPlatformFees,
				buyerProcessingFees: active.buyerProcessingFees,
				buyerPaidFees: active.buyerPaidFees,
				organizerPlatformFees: active.organizerPlatformFees,
				organizerProcessingFees: active.organizerProcessingFees,
				organizerAbsorbedFees: active.organizerAbsorbedFees,
				buyerPaidFeesBeforeRefunds: completed.buyerPaidFees,
				organizerAbsorbedFeesBeforeRefunds: completed.organizerAbsorbedFees,
				feePayerMode: completed.feePayerMode,
				influencerCommission: active.influencerCommission,
				organizerBeforeRefunds: completed.organizerNet,
				organizerNet,
				refunds: totalRefundedBuyer,
				refundedNet: totalRefundedNet,
				ticketsSold: this.sum(lines.filter((line) => line.kind === 'ticket'), (line) => line.quantity),
				merchandiseSold: this.sum(lines.filter((line) => line.kind === 'merchandise'), (line) => line.quantity),
				orders: paidOrders.length,
				completedOrdersCount: completedOrders.length,
				refundedOrdersCount: refundedOrders.length + partialRefundedOrdersCount,
			},
			activity: {
				pendingOrders: pendingOrders.length,
				pendingBuyerPaid: this.sum(pendingOrders, (order) => Number(order.total || 0)),
				refundedOrders: refundedOrders.length + partialRefundedOrdersCount,
				partialRefundedOrders: partialRefundedOrdersCount,
				refundedBuyerPaid: totalRefundedBuyer,
			},
			paidOrders,
			lines,
		};
	}

	private salesMetrics(orders: TicketOrderEntity[], partialRefunds = new Map<string, OrderPartialRefundSummary>()) {
		const { currency, summary, activity } = this.buildSummaryFromOrders(orders, partialRefunds);
		return { currency, summary, activity };
	}

	async summary(organizationId: string, user: SalesUser, eventId?: string) {
		await this.ensureOrganizationAccess(organizationId, user);
		const [orders, balance] = await Promise.all([
			this.getOrders(organizationId, eventId),
			this.getAdjustedBalance(organizationId, eventId, { skipSales: true }),
		]);
		const partialRefunds = await this.getPartialRefundsByOrderId(orders);
		const { currency, summary, activity, paidOrders, lines } = this.buildSummaryFromOrders(orders, partialRefunds);

		return {
			currency,
			summary,
			activity,
			balance: {
				...this.pickBalanceSnapshot(balance),
				byEvent: balance.byEvent,
			},
			orders: paidOrders.slice(0, 8).map((order) => this.toOrderRow(order, partialRefunds.get(order.id))),
			byEvent: this.groupLinesBy(lines, (line, order) => ({
				id: order.event?.id || 'unknown',
				name: order.event?.title || 'Event',
			}), paidOrders),
			byItemType: {
				tickets: this.summarizeLines(lines.filter((line) => line.kind === 'ticket')),
				merchandise: this.summarizeLines(lines.filter((line) => line.kind === 'merchandise')),
			},
			influencers: this.summarizeInfluencers(paidOrders),
		};
	}

	async orders(organizationId: string, user: SalesUser, query: PaginationQuery = {}) {
		await this.ensureOrganizationAccess(organizationId, user);
		if (!this.hasPaginationQuery(query)) {
			const allOrders = await this.getOrders(organizationId, query.eventId);
			const partialRefunds = await this.getPartialRefundsByOrderId(allOrders);
			const filtered = this.filterOrdersByStatus(allOrders, query.status, partialRefunds);
			return filtered.map((order) => this.toOrderRow(order, partialRefunds.get(order.id)));
		}
		const pagination = this.parsePagination(query);
		const status = this.normalizeOrderStatus(query.status);
		const builder = this.ticketOrdersRepository
			.createQueryBuilder('order')
			.leftJoinAndSelect('order.organization', 'organization')
			.leftJoinAndSelect('order.event', 'event')
			.leftJoinAndSelect('order.referralCode', 'referralCode')
			.leftJoinAndSelect('order.items', 'items')
			.where('organization.id = :organizationId', { organizationId })
			.orderBy('order.paidAt', 'DESC', 'NULLS LAST')
			.addOrderBy('order.createdAt', 'DESC')
			.skip((pagination.page - 1) * pagination.pageSize)
			.take(pagination.pageSize);
		if (status === 'refunded') {
			builder.andWhere(
				new Brackets((qb) => {
					qb.where('order.status = :refundedStatus', { refundedStatus: 'refunded' }).orWhere(
						"order.status = :paidStatus AND EXISTS (SELECT 1 FROM refund_requests r WHERE r.order_id = order.id::text AND r.status IN ('succeeded', 'manually_reconciled'))",
						{ paidStatus: 'paid' },
					);
				}),
			);
		} else if (status) {
			builder.andWhere('order.status = :status', { status });
		}
		if (query.eventId?.trim()) {
			builder.andWhere('event.id = :eventId', { eventId: query.eventId.trim() });
		}
		if (query.search?.trim()) {
			const search = `%${query.search.trim()}%`;
			builder.andWhere(
				new Brackets((qb) => {
					qb.where('order.customerName ILIKE :search', { search })
						.orWhere('order.customerEmail ILIKE :search', { search })
						.orWhere('event.title ILIKE :search', { search })
						.orWhere('referralCode.code ILIKE :search', { search });
				}),
			);
		}
		const [orders, total] = await builder.getManyAndCount();
		const partialRefunds = await this.getPartialRefundsByOrderId(orders);
		return this.paginated(
			orders.map((order) => this.toOrderRow(order, partialRefunds.get(order.id))),
			total,
			pagination.page,
			pagination.pageSize,
		);
	}

	async orderDetail(organizationId: string, orderId: string, user: SalesUser) {
		await this.ensureOrganizationAccess(organizationId, user);
		const order = await this.ticketOrdersRepository.findOne({
			where: { id: orderId, organization: { id: organizationId } },
		});
		if (!order) throw new NotFoundException('Sale not found');
		const partialRefunds = await this.getPartialRefundsByOrderId([order]);
		return this.toOrderDetail(order, partialRefunds.get(order.id));
	}

	async eventDetail(organizationId: string, eventId: string, user: SalesUser) {
		await this.ensureOrganizationAccess(organizationId, user);
		const orders = (await this.getOrders(organizationId)).filter((order) => order.event?.id === eventId);
		if (!orders.length) {
			return {
				eventId,
				summary: this.emptySummary(),
				orders: [],
				tickets: [],
				merchandise: [],
			};
		}
		const partialRefunds = await this.getPartialRefundsByOrderId(orders);
		const lines = orders
			.filter((order) => order.status === 'paid')
			.flatMap((order) => this.buildOrderLines(order, partialRefunds.get(order.id)));
		return {
			eventId,
			event: {
				id: orders[0].event?.id,
				title: orders[0].event?.title,
				startsAt: orders[0].event?.startsAt,
				endsAt: orders[0].event?.endsAt,
			},
			summary: this.summarizeOrders(orders, partialRefunds),
			orders: orders.map((order) => this.toOrderRow(order, partialRefunds.get(order.id))),
			tickets: this.summarizeLines(lines.filter((line) => line.kind === 'ticket')),
			merchandise: this.summarizeLines(lines.filter((line) => line.kind === 'merchandise')),
		};
	}

	async ticketDetail(organizationId: string, ticketTypeId: string, user: SalesUser, query: { status?: string } = {}) {
		await this.ensureOrganizationAccess(organizationId, user);
		const orders = await this.getOrders(organizationId);
		const partialRefunds = await this.getPartialRefundsByOrderId(orders);
		const filteredOrders = this.filterOrdersByStatus(orders, query.status || 'paid', partialRefunds);
		const lines = filteredOrders.flatMap((order) =>
			this.buildOrderLines(order, partialRefunds.get(order.id)).filter((line) => line.kind === 'ticket' && line.itemId === ticketTypeId),
		);
		const ticketType = await this.ticketTypesRepository.findOne({
			where: { id: ticketTypeId },
			relations: { event: { organization: true } },
		});
		if (!lines.length && (!ticketType || ticketType.event?.organization?.id !== organizationId)) {
			throw new NotFoundException('Ticket not found');
		}
		const matchingOrders = lines.length
			? filteredOrders.filter((order) => lines.some((line) => line.id.split(':')[0] === order.id))
			: filteredOrders.filter((order) => order.items.some((item) => item.ticketType?.id === ticketTypeId));
		const name = ticketType?.name || lines[0]?.name || 'Ticket';
		return {
			ticket: ticketType ?? null,
			summary: this.summarizeLines(lines)[0] ?? this.emptyLineSummary(ticketTypeId, name, 'ticket'),
			orders: matchingOrders.map((order) => this.toOrderRow(order, partialRefunds.get(order.id))),
			lines,
		};
	}

	async merchandiseDetail(organizationId: string, merchId: string, user: SalesUser, query: { status?: string } = {}) {
		await this.ensureOrganizationAccess(organizationId, user);
		const orders = await this.getOrders(organizationId);
		const partialRefunds = await this.getPartialRefundsByOrderId(orders);
		const filteredOrders = this.filterOrdersByStatus(orders, query.status || 'paid', partialRefunds);
		const lines = filteredOrders.flatMap((order) =>
			this.buildOrderLines(order, partialRefunds.get(order.id)).filter((line) => line.kind === 'merchandise' && line.itemId === merchId),
		);
		if (!lines.length) {
			return {
				merchandiseId: merchId,
				summary: this.emptyLineSummary(merchId, 'Merchandise', 'merchandise'),
				orders: [],
				lines: [],
			};
		}
		const orderIds = new Set(lines.map((line) => line.id.split(':')[0]));
		return {
			merchandiseId: merchId,
			summary: this.summarizeLines(lines)[0],
			orders: filteredOrders.filter((order) => orderIds.has(order.id)).map((order) => this.toOrderRow(order, partialRefunds.get(order.id))),
			lines,
		};
	}

	async balance(organizationId: string, user: SalesUser, eventId?: string) {
		await this.ensureOrganizationAccess(organizationId, user);
		return this.getAdjustedBalance(organizationId, eventId);
	}

	async earlyWithdrawalPreview(organizationId: string, user: SalesUser, amount?: number, eventId?: string) {
		const organization = await this.ensureOrganizationAccess(organizationId, user);
		const pricing = await this.platformSettingsService.getPricingSettings();
		const balance = await this.ledgerService.getBalance(organizationId, { synchronize: false, eventId });
		const reserved = await this.getReservedWithdrawalAmount(organizationId, eventId);

		let isPast12Hours = false;
		if (eventId) {
			const event = await this.eventsRepository.findOne({ where: { id: eventId } });
			const endsAt = event?.endsAt ? new Date(event.endsAt) : null;
			const startsAt = event?.startsAt ? new Date(event.startsAt) : null;
			const conclusion = endsAt && !isNaN(endsAt.getTime()) ? endsAt : (startsAt && !isNaN(startsAt.getTime()) ? startsAt : null);
			isPast12Hours = Boolean(conclusion && (conclusion.getTime() + 12 * 60 * 60 * 1000) <= Date.now());
		}

		const effectiveReservePercent = (organization.reserveExempt || isPast12Hours) ? 0 : pricing.organizerReservePercent;
		const reserve = this.calculateRiskReserve(Number(balance.available || 0) + Number(balance.pending || 0), effectiveReservePercent);
		const grossAvailable = this.roundMoney(Math.max(0, Number(balance.available || 0) + Number(balance.pending || 0) - reserved - reserve));
		const feePercent = organization.earlyWithdrawalEnabled && organization.earlyWithdrawalFeePercent != null
			? Number(organization.earlyWithdrawalFeePercent)
			: pricing.earlyWithdrawalFeePercent;
		const requested = this.roundMoney(Number(amount || grossAvailable));
		const feeAmount = this.roundMoney(Math.max(0, requested) * feePercent);
		return {
			currency: balance.currency || 'USD',
			amount: requested,
			grossAvailable,
			feePercent,
			feeAmount,
			netAmount: this.roundMoney(Math.max(0, requested - feeAmount)),
			feeSource: organization.earlyWithdrawalEnabled && organization.earlyWithdrawalFeePercent != null ? 'organization_override' : 'platform_default',
			earlyWithdrawalEnabled: pricing.earlyWithdrawalEnabled,
			reserveExempt: Boolean(organization.reserveExempt || isPast12Hours),
			eventId: eventId || null,
		};
	}

	async withdrawalPreview(organizationId: string, user: SalesUser, amount: number, withdrawalType: 'normal' | 'early' | 'instant' = 'normal', eventId?: string) {
		const organization = await this.ensureOrganizationAccess(organizationId, user);
		const balance = withdrawalType === 'normal' ? await this.getAdjustedBalance(organizationId, eventId) : await this.ledgerService.getBalance(organizationId, { synchronize: false, eventId });
		const requested = this.roundMoney(Number(amount || 0));
		const reserved = await this.getReservedWithdrawalAmount(organizationId, eventId);
		const pricing = await this.platformSettingsService.getPricingSettings();
		const grossAvailable = this.roundMoney(Number(balance.available || 0) + (withdrawalType === 'normal' ? 0 : Number(balance.pending || 0)));

		let isPast12Hours = false;
		if (eventId) {
			const event = await this.eventsRepository.findOne({ where: { id: eventId } });
			const endsAt = event?.endsAt ? new Date(event.endsAt) : null;
			const startsAt = event?.startsAt ? new Date(event.startsAt) : null;
			const conclusion = endsAt && !isNaN(endsAt.getTime()) ? endsAt : (startsAt && !isNaN(startsAt.getTime()) ? startsAt : null);
			isPast12Hours = Boolean(conclusion && (conclusion.getTime() + 12 * 60 * 60 * 1000) <= Date.now());
		}

		// Dispute reserve does not apply to concluded events past 12h, or standard matured payouts, or exempt orgs
		const effectiveReservePercent = (organization.reserveExempt || isPast12Hours || withdrawalType === 'normal') ? 0 : pricing.organizerReservePercent;
		const riskReserve = this.calculateRiskReserve(grossAvailable, effectiveReservePercent);
		const free = this.roundMoney(Math.max(0, grossAvailable - reserved - riskReserve));
		const early = withdrawalType === 'normal' ? 0 : this.roundMoney(Math.max(0, free - this.roundMoney(Number((await this.getAdjustedBalance(organizationId, eventId)).withdrawable || 0))));
		const earlyRelease = withdrawalType !== 'normal';
		const feePercent = withdrawalType === 'instant'
			? pricing.instantWithdrawalFeePercent
			: withdrawalType === 'early'
				? (organization.earlyWithdrawalEnabled && organization.earlyWithdrawalFeePercent != null ? Number(organization.earlyWithdrawalFeePercent) : pricing.earlyWithdrawalFeePercent)
				: 0;
		const feeAmount = this.roundMoney(requested * feePercent);
		const snapshot = `${organizationId}:${requested}:${free}:${reserved}:${riskReserve}:${withdrawalType}:${eventId || 'all'}`;
		return {
			amount: requested,
			currency: balance.currency,
			freeBalance: free,
			earlyReleaseBalance: early,
			heldReserve: this.roundMoney(reserved + riskReserve),
			withdrawalType,
			earlyRelease,
			feePercent,
			feeAmount,
			netAmount: this.roundMoney(requested - feeAmount),
			previewToken: Buffer.from(snapshot).toString('base64url'),
			reserveExempt: Boolean(organization.reserveExempt || isPast12Hours),
			eventId: eventId || null,
		};
	}

	async listWithdrawalRequests(organizationId: string, user: SalesUser, query: PaginationQuery = {}) {
		await this.ensureOrganizationAccess(organizationId, user);
		const where: any = { organization: { id: organizationId } };
		if (query.eventId?.trim()) {
			where.event = { id: query.eventId.trim() };
		}
		if (!this.hasPaginationQuery(query)) {
			return this.withdrawalRequestsRepository.find({
				where,
				relations: { event: true },
				order: { createdAt: 'DESC' },
			});
		}
		const pagination = this.parsePagination(query);
		const [items, total] = await this.withdrawalRequestsRepository.findAndCount({
			where,
			relations: { event: true },
			order: { createdAt: 'DESC' },
			skip: (pagination.page - 1) * pagination.pageSize,
			take: pagination.pageSize,
		});
		return this.paginated(items, total, pagination.page, pagination.pageSize);
	}

	async requestWithdrawal(
		organizationId: string,
		user: SalesUser,
		payload?: { amount?: number; note?: string; withdrawalType?: 'normal' | 'early' | 'instant'; acceptedEarlyWithdrawalFee?: boolean; previewToken?: string; eventId?: string },
	) {
		const organization = await this.ensureOrganizationAccess(organizationId, user);
		if (!organization.stripeAccountId) {
			throw new BadRequestException('Connect Stripe before requesting a withdrawal.');
		}
		if (!organization.stripePayoutsEnabled && !organization.stripeAccountId.startsWith('acct_mock_')) {
			throw new BadRequestException('Finish Stripe payout setup before requesting a withdrawal.');
		}
		let event: EventEntity | null = null;
		if (payload?.eventId?.trim()) {
			event = await this.eventsRepository.findOne({
				where: { id: payload.eventId.trim(), organization: { id: organizationId } },
			});
			if (!event) {
				throw new BadRequestException('Selected event not found in your organization.');
			}
		}
		const withdrawalType = payload?.withdrawalType === 'instant' ? 'instant' : payload?.withdrawalType === 'early' ? 'early' : 'normal';
		const pricing = await this.platformSettingsService.getPricingSettings();
		if (withdrawalType !== 'normal' && !pricing.earlyWithdrawalEnabled) throw new BadRequestException('Early and instant withdrawals are currently disabled.');
		if (withdrawalType !== 'normal' && payload?.acceptedEarlyWithdrawalFee !== true) throw new BadRequestException('Please accept the withdrawal fee before continuing.');
		const adjustedBalance = await this.getAdjustedBalance(organizationId, payload?.eventId?.trim());
		const balance = withdrawalType !== 'normal'
			? await this.ledgerService.getBalance(organizationId, { synchronize: false, eventId: payload?.eventId?.trim() })
			: adjustedBalance;
		const grossAvailable = withdrawalType !== 'normal'
			? this.roundMoney(Number(balance?.pending || 0) + Number(balance?.available || 0))
			: this.roundMoney(Number(adjustedBalance?.grossAvailable || adjustedBalance?.available || 0));
		const reserved = await this.getReservedWithdrawalAmount(organizationId, payload?.eventId?.trim());

		let isPast12Hours = false;
		if (event) {
			const endsAt = event.endsAt ? new Date(event.endsAt) : null;
			const startsAt = event.startsAt ? new Date(event.startsAt) : null;
			const conclusion = endsAt && !isNaN(endsAt.getTime()) ? endsAt : (startsAt && !isNaN(startsAt.getTime()) ? startsAt : null);
			isPast12Hours = Boolean(conclusion && (conclusion.getTime() + 12 * 60 * 60 * 1000) <= Date.now());
		}

		// When withdrawing standard matured funds, or when event is past 12h, or if reserveExempt: no risk reserve
		const effectiveReservePercent = (organization.reserveExempt || isPast12Hours || withdrawalType === 'normal') ? 0 : pricing.organizerReservePercent;
		const riskReserve = this.calculateRiskReserve(grossAvailable, effectiveReservePercent);
		const available = this.roundMoney(Math.max(0, grossAvailable - reserved - riskReserve));
		const currency = balance?.currency || 'USD';
		if (available <= 0) {
			throw new BadRequestException('No available balance to request yet.');
		}
		const amount = this.roundMoney(Number(payload?.amount || available));
		if (payload?.previewToken) {
			const fresh = await this.withdrawalPreview(organizationId, user, amount, withdrawalType, payload?.eventId?.trim());
			if (fresh.previewToken !== payload.previewToken) throw new BadRequestException('Your balance or withdrawal terms changed. Please review and confirm again.');
		}
		if (!Number.isFinite(amount) || amount <= 0) {
			throw new BadRequestException('Withdrawal amount must be greater than zero.');
		}
		if (amount > available) {
			throw new BadRequestException('Withdrawal amount cannot exceed the available balance.');
		}
		const minimum = this.getMinimumWithdrawalAmount();
		if (amount < minimum) {
			throw new BadRequestException(`Minimum withdrawal amount is ${this.formatMoney(minimum, currency)}.`);
		}

		const feePercent = withdrawalType === 'instant'
			? pricing.instantWithdrawalFeePercent
			: withdrawalType === 'early'
				? (organization.earlyWithdrawalEnabled && organization.earlyWithdrawalFeePercent != null ? Number(organization.earlyWithdrawalFeePercent) : pricing.earlyWithdrawalFeePercent)
				: 0;
		const feeAmount = this.roundMoney(amount * feePercent);
		const request = await this.withdrawalRequestsRepository.save(
			this.withdrawalRequestsRepository.create({
				organization,
				event: event || null,
				status: 'pending_review',
				amount,
				withdrawalType,
				feePercent,
				feeAmount,
				netAmount: this.roundMoney(amount - feeAmount),
				feeSnapshot: { feePercent, source: withdrawalType === 'early' && organization.earlyWithdrawalEnabled && organization.earlyWithdrawalFeePercent != null ? 'organization_override' : 'platform_default', capturedAt: new Date().toISOString() },
				currency,
				availableBalanceSnapshot: available,
				stripeAccountId: organization.stripeAccountId,
				requestedByUserId: user.id,
				requestedByEmail: user.email,
				requesterNote: payload?.note?.trim() || null,
				sourceEntryIds: [],
				metadata: {
					eventId: event?.id || null,
					eventTitle: event?.title || null,
					requestedAvailableBalance: available,
					grossAvailableBalance: grossAvailable,
					reservedBalance: reserved,
					riskReserve,
				},
			}),
		);
		await this.auditService.log(
			'organizer_withdrawal.requested',
			user,
			'withdrawal_request',
			request.id,
			{ amount, currency, organizationId },
			{ organizationId, availableBalanceSnapshot: available },
		);
		// Notifications are deliberately detached from the request path. Email rendering
		// and provider retries must never keep a withdrawal request open or take down the
		// API process after the database record has been committed.
		void this.notifyAdmins(
			'New Venue Spice withdrawal request',
			{
				eyebrow: 'Withdrawal request',
				title: 'New withdrawal request submitted',
				greeting: 'Hello team,',
				intro: `${organization.name} requested ${this.formatMoney(amount, currency)} for payout.`,
				rows: [
					{ label: 'Organizer', value: organization.name },
					{ label: 'Amount', value: this.formatMoney(amount, currency) },
					...(withdrawalType !== 'normal' ? [{ label: `${withdrawalType === 'instant' ? 'Instant' : 'Early'} withdrawal fee`, value: this.formatMoney(feeAmount, currency) }] : [{ label: 'Standard withdrawal fee', value: this.formatMoney(feeAmount, currency) }]),
					{ label: 'Requested by', value: user.email || organization.contactEmail || 'Unknown' },
					{ label: 'Available snapshot', value: this.formatMoney(available, currency) },
				],
				action: { label: 'Review withdrawals', url: this.adminUrl('/withdrawals') },
			},
		).catch((error) => this.logger.warn(`Withdrawal admin notification failed: ${error instanceof Error ? error.message : String(error)}`));
		void this.notifyOrganizer(
			organization,
			user.email,
			'Your Venue Spice withdrawal request was submitted',
			{
				eyebrow: 'Withdrawal request',
				title: 'Withdrawal request received',
				greeting: `Hello ${organization.name},`,
				intro: `Your withdrawal request for ${this.formatMoney(amount, currency)} has been submitted for admin review.`,
				rows: [
					{ label: 'Amount', value: this.formatMoney(amount, currency) },
					{ label: 'Status', value: 'Pending review' },
				],
				action: { label: 'Open account page', url: this.webUrl('/dashboard/account') },
			},
		).catch((error) => this.logger.warn(`Withdrawal organizer notification failed: ${error instanceof Error ? error.message : String(error)}`));
		return request;
	}

	async listAdminWithdrawalRequests(status?: string) {
		return this.withdrawalRequestsRepository.find({
			where: status ? { status: status as never } : {},
			relations: { organization: true, event: true },
			order: { createdAt: 'DESC' },
		});
	}

	async inspectOrganizationBalanceReconciliation(organizationId: string) {
		return this.ledgerService.inspectOrganizationBalanceReconciliation(organizationId);
	}

	async applyOrganizationBalanceReconciliation(
		organizationId: string,
		user: SalesUser,
		payload: { note: string; overrideAmount?: number },
	) {
		return this.ledgerService.applyOrganizationBalanceReconciliation(organizationId, payload, user);
	}

	async inspectUserBalanceReconciliation(userId: string) {
		const user = await this.usersRepository.findOne({ where: { id: userId } });
		if (!user) {
			throw new NotFoundException(`User with id "${userId}" was not found.`);
		}

		// Find directly owned organizations
		const ownedOrganizations = await this.organizationsRepository.find({
			where: { ownerUserId: userId },
			order: { createdAt: 'DESC' },
		});

		// Find organizations where user is an active member
		const memberships = await this.organizationMembersRepository.find({
			where: { userId, status: 'active' },
			relations: { organization: true },
		});

		const membershipOrganizations = memberships
			.map((m) => m.organization)
			.filter((org): org is OrganizationEntity => Boolean(org));

		// Combine unique organizations
		const orgMap = new Map<string, OrganizationEntity>();
		for (const org of ownedOrganizations) {
			orgMap.set(org.id, org);
		}
		for (const org of membershipOrganizations) {
			if (!orgMap.has(org.id)) {
				orgMap.set(org.id, org);
			}
		}

		const organizations = Array.from(orgMap.values());

		const reconciliations = await Promise.all(
			organizations.map(async (org) => {
				const inspection = await this.ledgerService.inspectOrganizationBalanceReconciliation(org.id);
				const isOwner = org.ownerUserId === userId;
				const memberRole = memberships.find((m) => m.organizationId === org.id)?.role;
				return {
					...inspection,
					userRelationship: isOwner ? 'owner' : (`member_${memberRole || 'staff'}`),
				};
			}),
		);

		const totalDiscrepancy = this.roundMoney(
			reconciliations.reduce((sum, item) => sum + item.discrepancy, 0),
		);
		const allConsistent = reconciliations.every((item) => item.isConsistent);

		return {
			user: {
				id: user.id,
				email: user.email,
				fullName: user.fullName,
				role: user.role,
			},
			organizationsCount: organizations.length,
			allConsistent,
			totalDiscrepancy,
			organizations: reconciliations,
		};
	}

	async applyUserBalanceReconciliation(
		userId: string,
		user: SalesUser,
		payload: { note: string; organizationId?: string; overrideAmount?: number },
	) {
		const targetUser = await this.usersRepository.findOne({ where: { id: userId } });
		if (!targetUser) {
			throw new NotFoundException(`User with id "${userId}" was not found.`);
		}

		const ownedOrganizations = await this.organizationsRepository.find({
			where: { ownerUserId: userId },
		});
		const memberships = await this.organizationMembersRepository.find({
			where: { userId, status: 'active' },
			relations: { organization: true },
		});
		const membershipOrganizations = memberships
			.map((m) => m.organization)
			.filter((org): org is OrganizationEntity => Boolean(org));

		const orgMap = new Map<string, OrganizationEntity>();
		for (const org of ownedOrganizations) orgMap.set(org.id, org);
		for (const org of membershipOrganizations) if (!orgMap.has(org.id)) orgMap.set(org.id, org);

		const organizations = Array.from(orgMap.values());

		if (!organizations.length) {
			throw new BadRequestException('User does not own or belong to any organizations to reconcile.');
		}

		if (payload.organizationId) {
			const org = organizations.find((o) => o.id === payload.organizationId);
			if (!org) {
				throw new BadRequestException('The specified organization is not associated with this user.');
			}
			return this.ledgerService.applyOrganizationBalanceReconciliation(
				org.id,
				{ note: payload.note, overrideAmount: payload.overrideAmount },
				user,
			);
		}

		// Reconcile all organizations associated with this user that have inconsistencies
		const results = [];
		for (const org of organizations) {
			const inspection = await this.ledgerService.inspectOrganizationBalanceReconciliation(org.id);
			if (!inspection.isConsistent) {
				const result = await this.ledgerService.applyOrganizationBalanceReconciliation(
					org.id,
					{ note: payload.note },
					user,
				);
				results.push(result);
			}
		}

		if (!results.length) {
			throw new BadRequestException('All organizations associated with this user are already consistent.');
		}

		return {
			success: true,
			userId,
			reconciledOrganizationsCount: results.length,
			results,
		};
	}

	async approveWithdrawalRequest(id: string, user: SalesUser, payload?: { note?: string }) {
		const request = await this.findWithdrawalRequest(id);
		if (!['pending_review', 'failed'].includes(request.status)) {
			throw new BadRequestException('Only pending or failed withdrawal requests can be approved.');
		}
		if (request.metadata?.beneficiaryType !== 'influencer') {
			const pricing = await this.platformSettingsService.getPricingSettings();
			const eventId = typeof request.event?.id === 'string' ? request.event.id : (typeof request.metadata?.eventId === 'string' ? request.metadata.eventId : undefined);
			const balance = await this.ledgerService.getBalance(request.organization.id, { synchronize: false, eventId });
			const gross = request.withdrawalType === 'normal'
				? Number(balance.available || 0)
				: Number(balance.available || 0) + Number(balance.pending || 0);
			const currentReservation = ['pending_review', 'approved', 'processing'].includes(request.status) ? Number(request.amount || 0) : 0;
			const reserved = Math.max(0, (await this.getReservedWithdrawalAmount(request.organization.id, eventId)) - currentReservation);

			let isPast12Hours = false;
			const event = request.event || (eventId ? await this.eventsRepository.findOne({ where: { id: eventId } }) : null);
			if (event) {
				const endsAt = event.endsAt ? new Date(event.endsAt) : null;
				const startsAt = event.startsAt ? new Date(event.startsAt) : null;
				const conclusion = endsAt && !isNaN(endsAt.getTime()) ? endsAt : (startsAt && !isNaN(startsAt.getTime()) ? startsAt : null);
				isPast12Hours = Boolean(conclusion && (conclusion.getTime() + 12 * 60 * 60 * 1000) <= Date.now());
			} else {
				const byEvent = await this.ledgerService.getEventBalances(request.organization.id);
				isPast12Hours = byEvent.length > 0 && byEvent.every(e => e.fundsStatus === 'settled' || (e as any).isPast12Hours || Number(e.pending || 0) <= 0);
			}

			// Concluded events past 12h, or standard matured payouts, or exempt orgs have 0% reserve hold
			const effectiveReservePercent = (request.organization?.reserveExempt || isPast12Hours || request.withdrawalType === 'normal') ? 0 : pricing.organizerReservePercent;
			const riskReserve = this.calculateRiskReserve(gross, effectiveReservePercent);
			const eligible = this.roundMoney(Math.max(0, gross - reserved - riskReserve));
			if (Number(request.amount || 0) > eligible) {
				throw new BadRequestException(`This withdrawal is no longer fully covered. Current eligible balance is ${this.formatMoney(eligible, request.currency || 'USD')}.`);
			}
		}
		request.status = 'approved';
		request.reviewedByUserId = user.id;
		request.reviewedByEmail = user.email;
		request.reviewedAt = new Date();
		request.adminNote = payload?.note?.trim() || request.adminNote || null;
		const saved = await this.withdrawalRequestsRepository.save(request);
		await this.auditService.log(
			'organizer_withdrawal.approved',
			user,
			'withdrawal_request',
			saved.id,
			{ status: saved.status, amount: Number(saved.amount), currency: saved.currency },
			{ organizationId: saved.organization?.id },
		);
		await this.notifyOrganizer(saved.organization, saved.requestedByEmail, 'Your Venue Spice withdrawal was approved', {
			eyebrow: 'Withdrawal approved',
			title: 'Withdrawal request approved',
			greeting: `Hello ${saved.organization?.name || 'there'},`,
			intro: `Your withdrawal request for ${this.formatMoney(Number(saved.amount), saved.currency)} has been approved. The team will release it from the admin payout queue.`,
			rows: [
				{ label: 'Amount', value: this.formatMoney(Number(saved.amount), saved.currency) },
				{ label: 'Status', value: 'Approved' },
			],
		});
		return saved;
	}

	async rejectWithdrawalRequest(id: string, user: SalesUser, payload?: { note?: string }) {
		const request = await this.findWithdrawalRequest(id);
		if (!['pending_review', 'approved', 'failed'].includes(request.status)) {
			throw new BadRequestException('This withdrawal request can no longer be rejected.');
		}
		request.status = 'rejected';
		request.reviewedByUserId = user.id;
		request.reviewedByEmail = user.email;
		request.reviewedAt = new Date();
		request.adminNote = payload?.note?.trim() || request.adminNote || null;
		const saved = await this.withdrawalRequestsRepository.save(request);
		await this.auditService.log(
			'organizer_withdrawal.rejected',
			user,
			'withdrawal_request',
			saved.id,
			{ status: saved.status, amount: Number(saved.amount), currency: saved.currency },
			{ organizationId: saved.organization?.id, adminNote: saved.adminNote },
		);
		await this.notifyOrganizer(saved.organization, saved.requestedByEmail, 'Your Venue Spice withdrawal was rejected', {
			eyebrow: 'Withdrawal rejected',
			title: 'Withdrawal request rejected',
			greeting: `Hello ${saved.organization?.name || 'there'},`,
			intro: `Your withdrawal request for ${this.formatMoney(Number(saved.amount), saved.currency)} was rejected.`,
			rows: [
				{ label: 'Amount', value: this.formatMoney(Number(saved.amount), saved.currency) },
				{ label: 'Reason', value: saved.adminNote || 'No reason provided' },
			],
		});
		return saved;
	}

	async payWithdrawalRequest(id: string, user: SalesUser) {
		const request = await this.findWithdrawalRequest(id);
		if (!['pending_review', 'approved', 'failed'].includes(request.status)) {
			throw new BadRequestException('This withdrawal request is not payable.');
		}
		const organization = request.organization;
		if (!organization?.stripeAccountId) {
			throw new BadRequestException('Organizer Stripe account is missing.');
		}
		if (!organization.stripePayoutsEnabled && !organization.stripeAccountId.startsWith('acct_mock_')) {
			throw new BadRequestException('Organizer Stripe payout setup is not complete.');
		}
		const amount = this.roundMoney(Number(request.amount || 0));
		const feeAmount = this.roundMoney(Number(request.feeAmount || 0));
		const payoutAmount = this.roundMoney(Number(request.netAmount ?? (amount - feeAmount)));
		const currency = request.currency || 'USD';
		if (request.metadata?.beneficiaryType === 'influencer') {
			return this.payInfluencerWithdrawalRequest(request, user, amount, currency);
		}
		const entries = await this.ledgerService.prepareWithdrawableEntries(
			organization.id,
			amount,
			request.sourceEntryIds ?? undefined,
			{ allowPending: request.withdrawalType !== 'normal', eventId: request.event?.id },
		);
		if (!entries.length) {
			throw new BadRequestException('Eligible ledger balance is no longer enough to pay this request.');
		}

		const attemptNumber = Number(request.metadata?.payoutAttempt || 0) + 1;
		request.status = 'processing';
		request.reviewedByUserId = user.id;
		request.reviewedByEmail = user.email;
		request.reviewedAt = request.reviewedAt ?? new Date();
		request.sourceEntryIds = entries.map((entry) => entry.id);
		request.metadata = {
			...(request.metadata ?? {}),
			payoutAttempt: attemptNumber,
		};
		await this.withdrawalRequestsRepository.save(request);

		if (organization.stripeAccountId.startsWith('acct_mock_')) {
			const payout = await this.ledgerService.recordPayoutSuccess(
				organization.id,
				entries,
				payoutAmount,
				currency,
				{
					mode: 'mock',
					mockTransferId: `tr_mock_${Date.now()}`,
					destination: organization.stripeAccountId,
					withdrawalRequestId: request.id,
				},
				user,
			);
			request.status = 'paid';
			request.paidAt = new Date();
			request.metadata = { ...(request.metadata ?? {}), payoutId: payout?.id, mode: 'mock' };
			const saved = await this.withdrawalRequestsRepository.save(request);
			await this.auditService.log('organizer_withdrawal.paid', user, 'withdrawal_request', saved.id, { amount, currency }, { organizationId: organization.id, mode: 'mock' });
			await this.notifyOrganizerPayoutPaid(saved);
			return saved;
		}

		try {
			const isInstant = request.withdrawalType === 'instant';
			const transfer = request.stripeTransferId
				? { id: request.stripeTransferId }
				: await this.createStripeTransfer(
					organization.stripeAccountId,
					payoutAmount,
					currency,
					organization.id,
					request.id,
					isInstant ? 'venue_spice_instant_withdrawal_transfer' : 'venue_spice_organizer_withdrawal',
					attemptNumber,
				);
			if (!request.stripeTransferId) {
				request.stripeTransferId = transfer.id;
				await this.withdrawalRequestsRepository.save(request);
			}

			let instantPayoutId: string | null = request.stripePayoutId ?? null;
			let instantPayoutWarning: string | null = null;
			if (isInstant && !instantPayoutId) {
				try {
					const instantPayout = await this.createStripePayout(
						organization.stripeAccountId,
						payoutAmount,
						currency,
						organization.id,
						request.id,
						attemptNumber,
					);
					instantPayoutId = instantPayout.id ?? null;
				} catch (instantError) {
					instantPayoutWarning = instantError instanceof Error ? instantError.message : 'Instant payout could not be triggered after transfer; funds were transferred to connected account.';
					this.logger.warn(`Transfer ${transfer.id} succeeded for withdrawal ${request.id}, but connected instant payout failed: ${instantPayoutWarning}`);
				}
			}

			const mode = isInstant && instantPayoutId ? 'stripe_instant_payout' : 'stripe_transfer';
			const payout = await this.ledgerService.recordPayoutSuccess(
				organization.id,
				entries,
				amount,
				currency,
				{
					mode,
					stripeTransferId: transfer.id,
					...(instantPayoutId ? { stripePayoutId: instantPayoutId } : {}),
					...(instantPayoutWarning ? { instantPayoutWarning } : {}),
					grossAmount: amount,
					actualTransferAmount: payoutAmount,
					venueSpiceFee: feeAmount,
					destination: organization.stripeAccountId,
					stripePayload: transfer,
					withdrawalRequestId: request.id,
				},
				user,
			);
			request.status = 'paid';
			request.paidAt = new Date();
			request.failedAt = null;
			request.stripeTransferId = transfer.id;
			if (instantPayoutId) request.stripePayoutId = instantPayoutId;
			request.metadata = {
				...(request.metadata ?? {}),
				payoutId: payout?.id,
				mode,
				...(instantPayoutWarning ? { instantPayoutWarning } : {}),
			};
			const saved = await this.withdrawalRequestsRepository.save(request);
			await this.auditService.log('organizer_withdrawal.paid', user, 'withdrawal_request', saved.id, { amount, currency }, { organizationId: organization.id, stripeTransferId: transfer.id, ...(instantPayoutId ? { stripePayoutId: instantPayoutId } : {}) });
			void this.notifyOrganizerPayoutPaid(saved).catch((notifyError) =>
				this.logger.warn(`Payout email notification failed for ${saved.id}: ${notifyError instanceof Error ? notifyError.message : String(notifyError)}`),
			);
			return saved;
		} catch (error) {
			const stripeMessage = error instanceof Error ? error.message : 'Stripe transfer failed.';
			const adminMessage = this.adminStripeTransferError(stripeMessage);
			const userMessage = this.userFacingPayoutDelayMessage(stripeMessage);
			await this.ledgerService.recordPayoutFailure(
				organization.id,
				entries,
				amount,
				currency,
				adminMessage,
				user,
				{
					destination: organization.stripeAccountId,
					withdrawalRequestId: request.id,
					stripeErrorMessage: stripeMessage,
					adminMessage,
					userMessage,
				},
			);
			request.status = 'failed';
			request.failedAt = new Date();
			request.adminNote = userMessage;
			request.metadata = { ...(request.metadata ?? {}), errorMessage: userMessage, userMessage, adminMessage, stripeErrorMessage: stripeMessage };
			await this.withdrawalRequestsRepository.save(request);
			await this.auditService.log('organizer_withdrawal.failed', user, 'withdrawal_request', request.id, { amount, currency, errorMessage: adminMessage }, { organizationId: organization.id });
			await this.notifyAdmins('Venue Spice withdrawal payout failed', {
				eyebrow: 'Payout failed',
				title: 'Withdrawal payout failed',
				greeting: 'Hello team,',
				intro: `${organization.name}'s withdrawal payout could not be sent.`,
				rows: [
					{ label: 'Organizer', value: organization.name },
					{ label: 'Amount', value: this.formatMoney(amount, currency) },
					{ label: 'Reason', value: adminMessage },
				],
				action: { label: 'Review withdrawals', url: this.adminUrl('/withdrawals') },
			});
			await this.notifyOrganizer(organization, request.requestedByEmail, 'Your Venue Spice payout is delayed', {
				eyebrow: 'Payout delayed',
				title: 'Your payout needs review',
				greeting: `Hello ${organization.name},`,
				intro: `Your payout request for ${this.formatMoney(amount, currency)} could not be completed yet. Our team has been notified and will review it.`,
				rows: [{ label: 'Reason', value: userMessage }],
			});
			throw new BadRequestException(adminMessage);
		}
	}

	async markWithdrawalRequestPaid(
		id: string,
		user: SalesUser,
		payload?: { reference?: string; method?: string; note?: string; amountPaid?: number },
	) {
		const request = await this.findWithdrawalRequest(id);
		if (!['pending_review', 'approved', 'failed'].includes(request.status)) {
			throw new BadRequestException('Only pending, approved, or failed withdrawal requests can be marked paid.');
		}
		const organization = request.organization;
		if (!organization) {
			throw new NotFoundException('Organization not found for this withdrawal request.');
		}

		const now = new Date();
		const method = payload?.method?.trim() || 'stripe_manual';
		const reference = payload?.reference?.trim() || '';
		const note = payload?.note?.trim() || '';
		const currency = request.currency || 'USD';
		const grossClaimAmount = this.roundMoney(Number(request.amount || 0));
		const defaultNet = this.roundMoney(Number(request.netAmount ?? (grossClaimAmount - Number(request.feeAmount || 0))));
		const requestedPaid = payload?.amountPaid != null && Number.isFinite(Number(payload.amountPaid)) && Number(payload.amountPaid) > 0
			? this.roundMoney(Number(payload.amountPaid))
			: defaultNet;
		const retainedFee = Math.max(0, this.roundMoney(grossClaimAmount - requestedPaid));
		const ledgerClaimAmount = Math.max(grossClaimAmount, requestedPaid);

		if (request.metadata?.beneficiaryType === 'influencer') {
			request.status = 'paid';
			request.paidAt = now;
			request.failedAt = null;
			request.reviewedByUserId = user.id;
			request.reviewedByEmail = user.email;
			request.reviewedAt = request.reviewedAt ?? now;
			if (reference.startsWith('tr_')) request.stripeTransferId = reference;
			if (reference.startsWith('po_')) request.stripePayoutId = reference;
			request.adminNote = note || (reference ? `Paid manually (${method}: ${reference})` : `Paid manually (${method})`);
			request.metadata = {
				...(request.metadata ?? {}),
				mode: 'manual_external_transfer',
				manualMethod: method,
				manualReference: reference || null,
				manualNote: note || null,
				actualTransferAmount: requestedPaid,
				recordedByUserId: user.id,
				recordedByEmail: user.email,
				recordedAt: now.toISOString(),
			};
			const saved = await this.withdrawalRequestsRepository.save(request);
			await this.auditService.log('influencer_withdrawal.marked_paid', user, 'withdrawal_request', saved.id, { amount: requestedPaid, currency, method, reference: reference || null }, { organizationId: organization.id });
			void this.notifyOrganizerPayoutPaid(saved).catch((notifyError) =>
				this.logger.warn(`Influencer manual payout notification failed for ${saved.id}: ${notifyError instanceof Error ? notifyError.message : String(notifyError)}`),
			);
			return saved;
		}

		const entries = await this.ledgerService.prepareWithdrawableEntries(
			organization.id,
			ledgerClaimAmount,
			request.sourceEntryIds ?? undefined,
			{ allowPending: true, eventId: request.event?.id },
		);
		if (!entries.length) {
			const currentBalance = await this.ledgerService.getBalance(organization.id, { synchronize: false, eventId: request.event?.id });
			throw new BadRequestException(
				`Eligible ledger balance (${this.formatMoney(Number(currentBalance.available || 0) + Number(currentBalance.pending || 0), currency)}) is not enough to settle ${this.formatMoney(ledgerClaimAmount, currency)}.`,
			);
		}

		const payout = await this.ledgerService.recordPayoutSuccess(
			organization.id,
			entries,
			ledgerClaimAmount,
			currency,
			{
				mode: 'manual_external_transfer',
				manualMethod: method,
				manualReference: reference || null,
				manualNote: note || null,
				grossAmount: grossClaimAmount,
				actualTransferAmount: requestedPaid,
				venueSpiceFee: retainedFee,
				destination: organization.stripeAccountId || null,
				withdrawalRequestId: request.id,
				recordedByUserId: user.id,
				recordedByEmail: user.email,
			},
			user,
		);

		request.status = 'paid';
		request.paidAt = now;
		request.failedAt = null;
		request.reviewedByUserId = user.id;
		request.reviewedByEmail = user.email;
		request.reviewedAt = request.reviewedAt ?? now;
		request.netAmount = requestedPaid;
		request.feeAmount = retainedFee;
		request.sourceEntryIds = entries.map((entry) => entry.id);
		if (reference.startsWith('tr_')) request.stripeTransferId = reference;
		if (reference.startsWith('po_')) request.stripePayoutId = reference;
		request.adminNote = note || (reference ? `Paid manually (${method}: ${reference})` : `Paid manually (${method})`);
		request.metadata = {
			...(request.metadata ?? {}),
			payoutId: payout?.id,
			mode: 'manual_external_transfer',
			manualMethod: method,
			manualReference: reference || null,
			manualNote: note || null,
			actualTransferAmount: requestedPaid,
			venueSpiceFee: retainedFee,
			recordedByUserId: user.id,
			recordedByEmail: user.email,
			recordedAt: now.toISOString(),
		};
		const saved = await this.withdrawalRequestsRepository.save(request);
		await this.auditService.log(
			'organizer_withdrawal.marked_paid',
			user,
			'withdrawal_request',
			saved.id,
			{ grossAmount: grossClaimAmount, amountPaid: requestedPaid, feeRetained: retainedFee, currency, method, reference: reference || null },
			{ organizationId: organization.id, eventId: request.event?.id || null },
		);
		void this.notifyOrganizerPayoutPaid(saved).catch((notifyError) =>
			this.logger.warn(`Manual payout notification failed for ${saved.id}: ${notifyError instanceof Error ? notifyError.message : String(notifyError)}`),
		);
		return saved;
	}

	async recordAdminManualTransfer(
		user: SalesUser,
		payload: {
			organizationId: string;
			eventId?: string;
			amount: number;
			method?: string;
			reference?: string;
			note?: string;
			allowPending?: boolean;
		},
	) {
		const organizationId = payload?.organizationId?.trim();
		if (!organizationId) {
			throw new BadRequestException('Organization is required.');
		}
		const organization = await this.organizationsRepository.findOne({ where: { id: organizationId } });
		if (!organization) {
			throw new NotFoundException('Organization not found.');
		}
		let event: EventEntity | null = null;
		if (payload?.eventId?.trim()) {
			event = await this.eventsRepository.findOne({
				where: { id: payload.eventId.trim(), organization: { id: organization.id } },
			});
			if (!event) {
				throw new BadRequestException('Selected event was not found for this organization.');
			}
		}

		const amount = this.roundMoney(Number(payload?.amount || 0));
		if (!Number.isFinite(amount) || amount <= 0) {
			throw new BadRequestException('Transfer amount must be greater than zero.');
		}

		const allowPending = payload?.allowPending !== false;
		const balanceBefore = await this.ledgerService.getBalance(organization.id, { synchronize: true, eventId: event?.id });
		const currency = balanceBefore.currency || 'USD';
		const entries = await this.ledgerService.prepareWithdrawableEntries(
			organization.id,
			amount,
			undefined,
			{ allowPending, eventId: event?.id },
		);
		if (!entries.length) {
			const eligible = this.roundMoney(Number(balanceBefore.available || 0) + (allowPending ? Number(balanceBefore.pending || 0) : 0));
			throw new BadRequestException(
				`Eligible balance (${this.formatMoney(eligible, currency)}) is not enough to record a ${this.formatMoney(amount, currency)} manual transfer.`,
			);
		}

		const now = new Date();
		const method = payload?.method?.trim() || 'stripe_manual';
		const reference = payload?.reference?.trim() || '';
		const note = payload?.note?.trim() || '';
		const ownerEmail = organization.contactEmail || (await this.getOrganizationOwnerEmail(organization));

		const request = await this.withdrawalRequestsRepository.save(
			this.withdrawalRequestsRepository.create({
				organization,
				event,
				status: 'paid',
				amount,
				withdrawalType: 'normal',
				feePercent: 0,
				feeAmount: 0,
				netAmount: amount,
				feeSnapshot: { source: 'manual_external_transfer', capturedAt: now.toISOString(), feePercent: 0 },
				currency,
				availableBalanceSnapshot: this.roundMoney(Number(balanceBefore.available || 0) + Number(balanceBefore.pending || 0)),
				stripeAccountId: organization.stripeAccountId || null,
				requestedByUserId: organization.ownerUserId || user.id,
				requestedByEmail: ownerEmail || user.email,
				reviewedByUserId: user.id,
				reviewedByEmail: user.email,
				reviewedAt: now,
				paidAt: now,
				stripeTransferId: reference.startsWith('tr_') ? reference : null,
				stripePayoutId: reference.startsWith('po_') ? reference : null,
				adminNote: note || (reference ? `Manual transfer (${method}: ${reference})` : `Manual transfer recorded (${method})`),
				sourceEntryIds: entries.map((entry) => entry.id),
				metadata: {
					mode: 'manual_external_transfer',
					isStandaloneManualTransfer: true,
					manualMethod: method,
					manualReference: reference || null,
					note: note || null,
					eventId: event?.id || null,
					eventTitle: event?.title || null,
					recordedByUserId: user.id,
					recordedByEmail: user.email,
					recordedAt: now.toISOString(),
				},
			}),
		);

		const payout = await this.ledgerService.recordPayoutSuccess(
			organization.id,
			entries,
			amount,
			currency,
			{
				mode: 'manual_external_transfer',
				isStandaloneManualTransfer: true,
				manualMethod: method,
				manualReference: reference || null,
				manualNote: note || null,
				destination: organization.stripeAccountId || null,
				withdrawalRequestId: request.id,
				recordedByUserId: user.id,
				recordedByEmail: user.email,
			},
			user,
		);

		request.metadata = {
			...(request.metadata ?? {}),
			payoutId: payout?.id,
		};
		const saved = await this.withdrawalRequestsRepository.save(request);

		await this.auditService.log(
			'organizer_withdrawal.manual_transfer_recorded',
			user,
			'withdrawal_request',
			saved.id,
			{ amount, currency, method, reference: reference || null, isStandaloneManualTransfer: true },
			{ organizationId: organization.id, eventId: event?.id || null, payoutId: payout?.id || null },
		);
		void this.notifyOrganizerPayoutPaid(saved).catch((notifyError) =>
			this.logger.warn(`Standalone manual transfer notification failed for ${saved.id}: ${notifyError instanceof Error ? notifyError.message : String(notifyError)}`),
		);
		return saved;
	}

	private async payInfluencerWithdrawalRequest(
		request: WithdrawalRequestEntity,
		user: SalesUser,
		amount: number,
		currency: string,
	) {
		const organization = request.organization;
		const paidRequests = await this.withdrawalRequestsRepository.find({
			where: { requestedByUserId: request.requestedByUserId ?? undefined, status: 'paid' },
		});
		const sourceIds = new Set(request.sourceEntryIds ?? []);
		const alreadyPaid = paidRequests.some((paidRequest) =>
			paidRequest.id !== request.id &&
			paidRequest.metadata?.beneficiaryType === 'influencer' &&
			(paidRequest.sourceEntryIds ?? []).some((sourceId) => sourceIds.has(sourceId)),
		);
		if (alreadyPaid) {
			throw new BadRequestException('One or more influencer commissions in this request have already been paid.');
		}
		const attemptNumber = Number(request.metadata?.payoutAttempt || 0) + 1;
		request.status = 'processing';
		request.reviewedByUserId = user.id;
		request.reviewedByEmail = user.email;
		request.reviewedAt = request.reviewedAt ?? new Date();
		request.metadata = { ...(request.metadata ?? {}), payoutAttempt: attemptNumber };
		await this.withdrawalRequestsRepository.save(request);

		try {
			const mock = organization.stripeAccountId!.startsWith('acct_mock_');
			const transferId = mock
				? `tr_mock_${Date.now()}`
				: (await this.createStripeTransfer(
					organization.stripeAccountId!,
					amount,
					currency,
					organization.id,
					request.id,
					'venue_spice_influencer_withdrawal',
					attemptNumber,
				)).id;
			request.status = 'paid';
			request.paidAt = new Date();
			request.failedAt = null;
			request.stripeTransferId = transferId;
			request.metadata = { ...(request.metadata ?? {}), mode: mock ? 'mock' : 'stripe_transfer' };
			const saved = await this.withdrawalRequestsRepository.save(request);
			await this.auditService.log(
				'influencer_withdrawal.paid',
				user,
				'withdrawal_request',
				saved.id,
				{ amount, currency },
				{ organizationId: organization.id, stripeTransferId: transferId },
			);
			await this.notifyOrganizerPayoutPaid(saved);
			return saved;
		} catch (error) {
			const stripeMessage = error instanceof Error ? error.message : 'Stripe transfer failed.';
			const adminMessage = this.adminStripeTransferError(stripeMessage);
			const userMessage = this.userFacingPayoutDelayMessage(stripeMessage);
			request.status = 'failed';
			request.failedAt = new Date();
			request.adminNote = userMessage;
			request.metadata = {
				...(request.metadata ?? {}),
				errorMessage: userMessage,
				userMessage,
				adminMessage,
				stripeErrorMessage: stripeMessage,
			};
			await this.withdrawalRequestsRepository.save(request);
			await this.auditService.log(
				'influencer_withdrawal.failed',
				user,
				'withdrawal_request',
				request.id,
				{ amount, currency, errorMessage: adminMessage },
				{ organizationId: organization.id },
			);
			throw new BadRequestException(adminMessage);
		}
	}

	async getStripePlatformBalance() {
		const secretKey = this.configService.get<string>('STRIPE_SECRET_KEY');
		if (!secretKey) {
			throw new BadRequestException('Stripe is not configured on this server.');
		}
		const response = await fetch('https://api.stripe.com/v1/balance', {
			headers: { Authorization: `Bearer ${secretKey}` },
		});
		const payload = await response.json() as {
			available?: Array<{ amount: number; currency: string; source_types?: Record<string, number> }>;
			pending?: Array<{ amount: number; currency: string; source_types?: Record<string, number> }>;
			connect_reserved?: Array<{ amount: number; currency: string; source_types?: Record<string, number> }>;
			instant_available?: Array<{ amount: number; currency: string; source_types?: Record<string, number> }>;
			error?: { message?: string };
		};
		if (!response.ok) {
			throw new BadRequestException(payload.error?.message ?? 'Unable to fetch Stripe balance.');
		}
		const normalize = (items?: Array<{ amount: number; currency: string; source_types?: Record<string, number> }>) =>
			(items ?? []).map((item) => ({
				amount: this.roundMoney(Number(item.amount || 0) / 100),
				currency: String(item.currency || 'usd').toUpperCase(),
				sourceTypes: item.source_types ?? {},
			}));
		return {
			available: normalize(payload.available),
			pending: normalize(payload.pending),
			connectReserved: normalize(payload.connect_reserved),
			instantAvailable: normalize(payload.instant_available),
		};
	}

	async createStripeDashboardLink(organizationId: string, user: SalesUser) {
		const organization = await this.ensureOrganizationAccess(organizationId, user);
		if (!organization.stripeAccountId) {
			throw new BadRequestException('Connect Stripe before opening the payout dashboard.');
		}
		if (organization.stripeAccountId.startsWith('acct_mock_')) {
			return {
				url: this.configService.get<string>('STRIPE_DASHBOARD_URL', 'https://dashboard.stripe.com/test/dashboard'),
				mode: 'mock',
			};
		}
		const secretKey = this.configService.get<string>('STRIPE_SECRET_KEY');
		if (!secretKey) {
			throw new BadRequestException('Stripe is not configured on this server.');
		}
		const response = await fetch(
			`https://api.stripe.com/v1/accounts/${encodeURIComponent(organization.stripeAccountId)}/login_links`,
			{
				method: 'POST',
				headers: {
					Authorization: `Bearer ${secretKey}`,
					'Content-Type': 'application/x-www-form-urlencoded',
				},
			},
		);
		const payload = await response.json() as { url?: string; error?: { message?: string } };
		if (!response.ok || !payload.url) {
			throw new BadRequestException(payload.error?.message ?? 'Unable to create Stripe dashboard link.');
		}
		return { url: payload.url, mode: 'live' };
	}

	private async findWithdrawalRequest(id: string) {
		const request = await this.withdrawalRequestsRepository.findOne({
			where: { id },
			relations: { organization: true, event: true },
		});
		if (!request) throw new NotFoundException('Withdrawal request not found');
		return request;
	}

	private pickBalanceSnapshot(balance: Awaited<ReturnType<OrganizerSalesService['getAdjustedBalance']>>) {
		return {
			currency: balance.currency,
			pending: balance.pending,
			available: balance.available,
			withdrawable: balance.withdrawable,
			grossAvailable: balance.grossAvailable,
			reserved: balance.reserved,
			withdrawalReserved: balance.withdrawalReserved,
			riskReserve: balance.riskReserve,
			reservePercent: balance.reservePercent,
			reserveExempt: balance.reserveExempt,
			paidOut: balance.paidOut,
			reversed: balance.reversed,
			totalEarned: balance.totalEarned,
		};
	}

	private async getAdjustedBalance(
		organizationId: string,
		eventId?: string,
		options?: { skipSales?: boolean },
	) {
		const organization = await this.organizationsRepository.findOne({ where: { id: organizationId } });
		const [initialBalance, rawByEvent, reservedSummary, pricing] = await Promise.all([
			this.ledgerService.getBalance(organizationId, { synchronize: false, eventId }),
			eventId ? Promise.resolve(undefined) : this.ledgerService.getEventBalances(organizationId),
			this.getReservedWithdrawalSummary(organizationId),
			this.platformSettingsService.getPricingSettings(),
		]);
		let balance = initialBalance;
		let byEvent = rawByEvent;
		const reserved = eventId ? (reservedSummary.byEventId.get(eventId) ?? 0) : reservedSummary.totalReserved;
		const grossAvailable = Number(balance.available || 0);

		let isPast12Hours = false;
		if (eventId) {
			const event = await this.eventsRepository.findOne({ where: { id: eventId } });
			const endsAt = event?.endsAt ? new Date(event.endsAt) : null;
			const startsAt = event?.startsAt ? new Date(event.startsAt) : null;
			const conclusion = endsAt && !isNaN(endsAt.getTime()) ? endsAt : (startsAt && !isNaN(startsAt.getTime()) ? startsAt : null);
			isPast12Hours = Boolean(conclusion && (conclusion.getTime() + 12 * 60 * 60 * 1000) <= Date.now());
		}

		let totalRiskReserve = 0;
		if (!organization?.reserveExempt) {
			if (eventId) {
				if (!isPast12Hours) {
					totalRiskReserve = this.calculateRiskReserve(grossAvailable, pricing.organizerReservePercent);
				}
			} else if (byEvent) {
				for (const eb of byEvent) {
					if (!eb.isPast12Hours) {
						totalRiskReserve += this.calculateRiskReserve(eb.available, pricing.organizerReservePercent);
					}
				}
			}
		}

		const riskReserve = this.roundMoney(totalRiskReserve);
		let withdrawable = this.roundMoney(Math.max(0, grossAvailable - reserved - riskReserve));

		if (eventId) {
			const orgBalance = await this.ledgerService.getBalance(organizationId, { synchronize: false });
			const orgReserved = reservedSummary.totalReserved;
			const orgGross = Number(orgBalance.available || 0);
			const orgRiskReserve = isPast12Hours ? 0 : this.calculateRiskReserve(orgGross, pricing.organizerReservePercent);
			const orgWithdrawable = this.roundMoney(Math.max(0, orgGross - orgReserved - orgRiskReserve));
			withdrawable = Math.min(withdrawable, orgWithdrawable);
		}

		let salesBreakdown: ReturnType<OrganizerSalesService['buildSummaryFromOrders']> | undefined;
		let enrichedByEvent: Array<Record<string, unknown>> | undefined = byEvent;
		if (!options?.skipSales) {
			const orders = await this.getOrders(organizationId, eventId);
			const partialRefunds = await this.getPartialRefundsByOrderId(orders);
			salesBreakdown = this.buildSummaryFromOrders(orders, partialRefunds);

			if (byEvent) {
				const ordersByEventId = new Map<string, TicketOrderEntity[]>();
				for (const order of orders) {
					const eid = order.event?.id;
					if (!eid) continue;
					const list = ordersByEventId.get(eid) ?? [];
					list.push(order);
					ordersByEventId.set(eid, list);
				}
				enrichedByEvent = byEvent.map((eb) => {
					const eventWithdrawalReserved = reservedSummary.byEventId.get(eb.eventId) ?? 0;
					const eventRiskReserve = (organization?.reserveExempt || eb.isPast12Hours)
						? 0
						: this.calculateRiskReserve(eb.available, pricing.organizerReservePercent);
					const eventWithdrawable = Math.min(
						withdrawable,
						this.roundMoney(Math.max(0, eb.available - eventWithdrawalReserved - eventRiskReserve)),
					);
					const eventOrders = ordersByEventId.get(eb.eventId) ?? [];
					const eventSales = this.buildSummaryFromOrders(eventOrders, partialRefunds);
					return {
						...eb,
						netEarnings: eb.grossEarnings,
						withdrawable: eventWithdrawable,
						withdrawalReserved: this.roundMoney(eventWithdrawalReserved),
						riskReserve: this.roundMoney(eventRiskReserve),
						reserved: this.roundMoney(eventWithdrawalReserved + eventRiskReserve),
						sales: eventSales.summary,
						activity: eventSales.activity,
					};
				});
			}
		}

		return {
			...balance,
			grossAvailable: this.roundMoney(grossAvailable),
			reserved: this.roundMoney(reserved + riskReserve),
			withdrawalReserved: this.roundMoney(reserved),
			riskReserve: this.roundMoney(riskReserve),
			reservePercent: (organization?.reserveExempt || isPast12Hours) ? 0 : pricing.organizerReservePercent,
			reserveExempt: Boolean(organization?.reserveExempt || isPast12Hours),
			withdrawable,
			available: withdrawable,
			byEvent: enrichedByEvent,
			...(salesBreakdown ? { sales: salesBreakdown.summary, activity: salesBreakdown.activity } : {}),
		};
	}

	private calculateRiskReserve(balance: number, reservePercent: number) {
		const percent = Math.min(1, Math.max(0, Number(reservePercent || 0)));
		return this.roundMoney(Math.max(0, balance) * percent);
	}

	private async getReservedWithdrawalSummary(organizationId: string) {
		const requests = await this.withdrawalRequestsRepository.find({
			where: {
				organization: { id: organizationId },
				status: In(['pending_review', 'approved', 'processing']),
			},
			relations: { event: true },
		});
		const byEventId = new Map<string, number>();
		let totalReserved = 0;
		for (const request of requests) {
			const amt = Number(request.amount || 0);
			totalReserved += amt;
			const eid = request.event?.id;
			if (eid) {
				byEventId.set(eid, this.roundMoney((byEventId.get(eid) ?? 0) + amt));
			}
		}
		return {
			totalReserved: this.roundMoney(totalReserved),
			byEventId,
		};
	}

	private async getReservedWithdrawalAmount(organizationId: string, eventId?: string) {
		const summary = await this.getReservedWithdrawalSummary(organizationId);
		return eventId ? (summary.byEventId.get(eventId) ?? 0) : summary.totalReserved;
	}

	private async createStripeTransfer(
		accountId: string,
		amount: number,
		currency: string,
		organizationId: string,
		withdrawalRequestId?: string,
		source = 'venue_spice_organizer_withdrawal',
		attemptNumber = 1,
	) {
		const secretKey = this.configService.get<string>('STRIPE_SECRET_KEY');
		if (!secretKey) {
			throw new BadRequestException('Stripe is not configured on this server.');
		}
		const params = new URLSearchParams();
		params.set('amount', String(Math.round(amount * 100)));
		params.set('currency', currency.toLowerCase());
		params.set('destination', accountId);
		params.set('metadata[organizationId]', organizationId);
		params.set('metadata[source]', source);
		if (withdrawalRequestId) params.set('metadata[withdrawalRequestId]', withdrawalRequestId);

		const response = await fetch('https://api.stripe.com/v1/transfers', {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${secretKey}`,
				'Content-Type': 'application/x-www-form-urlencoded',
				'Idempotency-Key': `organizer-withdrawal:${withdrawalRequestId || organizationId}:attempt-${attemptNumber}:${Math.round(amount * 100)}`,
			},
			body: params,
		});
		const payload = await response.json() as { id?: string; error?: { message?: string } };
		if (!response.ok || !payload.id) {
			throw new BadRequestException(payload.error?.message ?? 'Unable to transfer available balance.');
		}
		return payload;
	}

	private async createStripePayout(
		accountId: string,
		amount: number,
		currency: string,
		organizationId: string,
		withdrawalRequestId?: string,
		attemptNumber = 1,
	) {
		const secretKey = this.configService.get<string>('STRIPE_SECRET_KEY');
		if (!secretKey) throw new BadRequestException('Stripe is not configured on this server.');
		const params = new URLSearchParams();
		params.set('amount', String(Math.round(amount * 100)));
		params.set('currency', currency.toLowerCase());
		params.set('method', 'instant');
		params.set('metadata[organizationId]', organizationId);
		params.set('metadata[source]', 'venue_spice_instant_withdrawal');
		if (withdrawalRequestId) params.set('metadata[withdrawalRequestId]', withdrawalRequestId);
		const response = await fetch('https://api.stripe.com/v1/payouts', {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${secretKey}`,
				'Content-Type': 'application/x-www-form-urlencoded',
				'Stripe-Account': accountId,
				'Idempotency-Key': `instant-withdrawal:${withdrawalRequestId || organizationId}:attempt-${attemptNumber}:${Math.round(amount * 100)}`,
			},
			body: params,
		});
		const payload = await response.json() as { id?: string; error?: { message?: string } };
		if (!response.ok || !payload.id) throw new BadRequestException(payload.error?.message ?? 'Unable to create instant payout.');
		return payload;
	}

	private async getOrders(organizationId: string, eventId?: string) {
		// Sales rows use order snapshots, not ledger balances. Avoid eager-loading
		// issued tickets and nested event/organization graphs for every order.
		const qb = this.ticketOrdersRepository.createQueryBuilder('order')
			.leftJoin('order.organization', 'organization')
			.leftJoin('order.event', 'event').addSelect(['event.id', 'event.title', 'event.startsAt', 'event.endsAt'])
			.leftJoin('order.referralCode', 'referralCode').addSelect(['referralCode.id', 'referralCode.code'])
			.leftJoinAndSelect('order.items', 'items')
			.leftJoin('items.ticketType', 'ticketType').addSelect('ticketType.id')
			.where('organization.id = :organizationId', { organizationId });

		if (eventId?.trim()) {
			qb.andWhere('event.id = :eventId', { eventId: eventId.trim() });
		}

		return qb
			.orderBy('order.paidAt', 'DESC', 'NULLS LAST')
			.addOrderBy('order.createdAt', 'DESC')
			.getMany();
	}

	private parsePagination(query: PaginationQuery) {
		const page = Math.max(1, Number.parseInt(String(query.page ?? '1'), 10) || 1);
		const requestedPageSize = Number.parseInt(String(query.pageSize ?? '8'), 10) || 8;
		const pageSize = Math.min(50, Math.max(1, requestedPageSize));
		return { page, pageSize };
	}

	private hasPaginationQuery(query: PaginationQuery) {
		return Boolean(query.page ?? query.pageSize ?? query.search ?? query.status ?? query.eventId);
	}

	private normalizeOrderStatus(status?: string) {
		const normalized = String(status || '').trim().toLowerCase();
		if (!normalized || normalized === 'all') return undefined;
		if (['pending', 'paid', 'cancelled', 'refunded'].includes(normalized)) {
			return normalized as TicketOrderEntity['status'];
		}
		return undefined;
	}

	private async getPartialRefundsByOrderId(orders: TicketOrderEntity[]) {
		const paidOrders = orders.filter((order) => order.status === 'paid');
		const map = new Map<string, OrderPartialRefundSummary>();
		if (!paidOrders.length) return map;

		const paidOrderById = new Map(paidOrders.map((order) => [order.id, order]));
		const refunds = await this.refundsRepository
			.createQueryBuilder('refund')
			.where('refund.orderId IN (:...orderIds)', { orderIds: paidOrders.map((order) => order.id) })
			.andWhere("refund.status IN ('succeeded', 'manually_reconciled')")
			.getMany();

		for (const refund of refunds) {
			const order = paidOrderById.get(refund.orderId);
			if (!order) continue;

			const snapshot = refund.policySnapshot as {
				refundedSubtotal?: number;
				taxPortion?: number;
				refundComponents?: { tickets?: number };
			} | null | undefined;
			const organizerTaxPortion = order.taxProvider === 'organizer' ? Number(snapshot?.taxPortion || 0) : 0;
			const rawTax = Number(snapshot?.taxPortion || 0);
			const rawNet = snapshot?.refundedSubtotal != null
				? Number(snapshot.refundedSubtotal) + (snapshot?.refundComponents ? organizerTaxPortion : 0)
				: Number(refund.amount || 0);
			const current = map.get(order.id) ?? {
				buyerRefunded: 0,
				organizerNetDeducted: 0,
				taxRefunded: 0,
				organizerTaxRefunded: 0,
				count: 0,
			};
			const orderTotal = Number(order.total || 0);
			const orderOrganizerNet = Number(order.organizerNet || 0);
			const orderTax = Number(order.tax || 0);

			current.buyerRefunded = Math.min(orderTotal, this.roundMoney(current.buyerRefunded + Number(refund.amount || 0)));
			current.organizerNetDeducted = Math.min(
				orderOrganizerNet,
				this.roundMoney(current.organizerNetDeducted + Math.max(0, rawNet)),
			);
			current.taxRefunded = Math.min(orderTax, this.roundMoney(current.taxRefunded + Math.max(0, rawTax)));
			current.organizerTaxRefunded = Math.min(orderTax, this.roundMoney(current.organizerTaxRefunded + Math.max(0, organizerTaxPortion)));
			current.count += 1;
			map.set(order.id, current);
		}

		return map;
	}

	private filterOrdersByStatus(
		orders: TicketOrderEntity[],
		status?: string,
		partialRefunds?: Map<string, OrderPartialRefundSummary>,
	) {
		const normalized = this.normalizeOrderStatus(status);
		if (!normalized) return orders;
		if (normalized === 'refunded' && partialRefunds) {
			return orders.filter(
				(order) => order.status === 'refunded' || (order.status === 'paid' && (partialRefunds.get(order.id)?.count ?? 0) > 0),
			);
		}
		return orders.filter((order) => order.status === normalized);
	}

	private paginated<T>(items: T[], total: number, page: number, pageSize: number) {
		return {
			items,
			total,
			page,
			pageSize,
			pageCount: Math.max(1, Math.ceil(total / pageSize)),
		};
	}

	private toOrderRow(order: TicketOrderEntity, partialRefund?: OrderPartialRefundSummary) {
		const lines = this.buildOrderLines(order, partialRefund);
		const originalOrganizerNet = Number(order.organizerNet || 0);
		const partialNetDeducted = order.status === 'paid' ? (partialRefund?.organizerNetDeducted ?? 0) : 0;
		const partialBuyerRefunded = order.status === 'paid' ? (partialRefund?.buyerRefunded ?? 0) : 0;
		const isPartiallyRefunded = order.status === 'paid' && Boolean(partialRefund && partialRefund.count > 0);
		const effectiveOrganizerNet = order.status === 'refunded'
			? 0
			: this.roundMoney(Math.max(0, originalOrganizerNet - partialNetDeducted));
		const refundedAmount = order.status === 'refunded'
			? Number(order.total || 0)
			: partialBuyerRefunded;
		const refundedOrganizerNet = order.status === 'refunded'
			? originalOrganizerNet
			: partialNetDeducted;
		return {
			id: order.id,
			eventId: order.event?.id,
			eventTitle: order.event?.title || 'Event',
			customerName: order.customerName,
			customerEmail: order.customerEmail,
			status: order.status,
			paidAt: this.toIso(order.paidAt || order.createdAt),
			currency: order.currency,
			buyerPaid: Number(order.total || 0),
			grossSales: this.feeSnapshotNumber(order, 'grossSubtotal', Number(order.subtotal || 0)),
			tax: Number(order.tax || 0),
			discounts: this.feeSnapshotNumber(order, 'discountAmount', 0),
			venueSpiceFees: Number(order.platformFee || 0),
			processingFees: Number(order.processingFee || 0),
			influencerCommission: this.feeSnapshotNumber(order, 'influencerCommission', 0),
			organizerNet: effectiveOrganizerNet,
			originalOrganizerNet,
			refundedAmount,
			refundedOrganizerNet,
			isPartiallyRefunded,
			feePayer: order.feePayer,
			couponCode: order.referralCode?.code ?? this.feeSnapshotString(order, 'discountCode'),
			ticketQuantity: lines.filter((line) => line.kind === 'ticket').reduce((sum, line) => sum + line.quantity, 0),
			merchandiseQuantity: lines.filter((line) => line.kind === 'merchandise').reduce((sum, line) => sum + line.quantity, 0),
			lineItems: lines.map((line) => ({
				id: line.id,
				kind: line.kind,
				name: line.name,
				quantity: line.quantity,
			})),
		};
	}

	private toOrderDetail(order: TicketOrderEntity, partialRefund?: OrderPartialRefundSummary) {
		return {
			...this.toOrderRow(order, partialRefund),
			stripeCheckoutSessionId: order.stripeCheckoutSessionId,
			stripePaymentIntentId: order.stripePaymentIntentId,
			termsAcceptedAt: this.toIso(order.termsAcceptedAt),
			createdAt: this.toIso(order.createdAt),
			updatedAt: this.toIso(order.updatedAt),
			event: order.event,
			organization: order.organization,
			items: this.buildOrderLines(order, partialRefund),
			feeSnapshot: order.feeSnapshot,
			providerPayload: order.providerPayload,
		};
	}

	private buildOrderLines(order: TicketOrderEntity, partialRefund?: OrderPartialRefundSummary): SalesLine[] {
		const ticketGross = order.items.reduce((sum, item) => sum + Number(item.lineTotal || 0), 0);
		const addOns = this.getOrderAddOns(order);
		const addOnGross = addOns.reduce((sum, item) => sum + Number(item.lineTotal || 0), 0);
		const grossSubtotal = this.feeSnapshotNumber(order, 'grossSubtotal', ticketGross + addOnGross);
		const discountAmount = this.feeSnapshotNumber(order, 'discountAmount', 0);
		const influencerCommission = this.feeSnapshotNumber(order, 'influencerCommission', 0);
		const platformFee = Number(order.platformFee || 0);
		const processingFee = Number(order.processingFee || 0);
		const organizerNet = this.roundMoney(
			Math.max(0, Number(order.organizerNet || 0) - (order.status === 'paid' ? (partialRefund?.organizerNetDeducted ?? 0) : 0)),
		);
		const allocate = (gross: number) => {
			const ratio = grossSubtotal > 0 ? gross / grossSubtotal : 0;
			return {
				discount: this.roundMoney(discountAmount * ratio),
				influencerCommission: this.roundMoney(influencerCommission * ratio),
				venueSpiceFee: this.roundMoney(platformFee * ratio),
				processingFee: this.roundMoney(processingFee * ratio),
				organizerNet: this.roundMoney(organizerNet * ratio),
			};
		};
		const tickets = order.items.map((item): SalesLine => {
			const gross = Number(item.lineTotal || 0);
			const money = allocate(gross);
			return {
				id: `${order.id}:${item.id}`,
				kind: 'ticket',
				itemId: item.ticketType?.id || item.id,
				name: item.ticketName,
				quantity: item.quantity,
				unitPrice: Number(item.unitPrice || 0),
				gross,
				currency: order.currency,
				...money,
			};
		});
		const merch = addOns.map((item): SalesLine => {
			const gross = Number(item.lineTotal || 0);
			const money = allocate(gross);
			return {
				id: `${order.id}:${item.id}`,
				kind: 'merchandise',
				itemId: item.id,
				name: item.name,
				quantity: item.quantity,
				unitPrice: item.unitPrice,
				gross,
				currency: order.currency,
				...money,
			};
		});
		return [...tickets, ...merch];
	}

	private getOrderAddOns(order: TicketOrderEntity) {
		const addOns = order.feeSnapshot?.addOns;
		if (!Array.isArray(addOns)) return [];
		return addOns.map((item) => {
			const record = item as Record<string, unknown>;
			const quantity = Number(record.quantity || 0);
			const unitPrice = Number(record.unitPrice || 0);
			return {
				id: String(record.id || record.name || 'add-on'),
				name: String(record.name || 'Merchandise'),
				quantity,
				unitPrice,
				lineTotal: Number(record.lineTotal ?? quantity * unitPrice),
			};
		}).filter((item) => item.quantity > 0);
	}

	private summarizeOrders(orders: TicketOrderEntity[], partialRefunds = new Map<string, OrderPartialRefundSummary>()) {
		return this.buildSummaryFromOrders(orders, partialRefunds).summary;
	}

	private summarizeLines(lines: SalesLine[]) {
		const buckets = new Map<string, {
			id: string;
			name: string;
			kind: SalesLine['kind'];
			quantity: number;
			gross: number;
			discount: number;
			influencerCommission: number;
			venueSpiceFee: number;
			processingFee: number;
			organizerNet: number;
			currency: string;
		}>();
		for (const line of lines) {
			const key = `${line.kind}:${line.itemId}`;
			const bucket = buckets.get(key) ?? {
				id: line.itemId,
				name: line.name,
				kind: line.kind,
				quantity: 0,
				gross: 0,
				discount: 0,
				influencerCommission: 0,
				venueSpiceFee: 0,
				processingFee: 0,
				organizerNet: 0,
				currency: line.currency,
			};
			bucket.quantity += line.quantity;
			bucket.gross += line.gross;
			bucket.discount += line.discount;
			bucket.influencerCommission += line.influencerCommission;
			bucket.venueSpiceFee += line.venueSpiceFee;
			bucket.processingFee += line.processingFee;
			bucket.organizerNet += line.organizerNet;
			buckets.set(key, bucket);
		}
		return Array.from(buckets.values()).map((bucket) => this.roundSummary(bucket));
	}

	private groupLinesBy(
		lines: SalesLine[],
		getIdentity: (line: SalesLine, order: TicketOrderEntity) => { id: string; name: string },
		orders: TicketOrderEntity[],
	) {
		const orderById = new Map(orders.map((order) => [order.id, order]));
		const buckets = new Map<string, { id: string; name: string; gross: number; organizerNet: number; quantity: number }>();
		for (const line of lines) {
			const order = orderById.get(line.id.split(':')[0]);
			if (!order) continue;
			const identity = getIdentity(line, order);
			const bucket = buckets.get(identity.id) ?? { ...identity, gross: 0, organizerNet: 0, quantity: 0 };
			bucket.gross += line.gross;
			bucket.organizerNet += line.organizerNet;
			bucket.quantity += line.quantity;
			buckets.set(identity.id, bucket);
		}
		return Array.from(buckets.values()).map((bucket) => this.roundSummary(bucket));
	}

	private summarizeInfluencers(orders: TicketOrderEntity[]) {
		const buckets = new Map<string, { code: string; gross: number; commission: number; orders: number }>();
		for (const order of orders) {
			const code = order.referralCode?.code ?? this.feeSnapshotString(order, 'discountCode');
			if (!code) continue;
			const bucket = buckets.get(code) ?? { code, gross: 0, commission: 0, orders: 0 };
			bucket.gross += this.feeSnapshotNumber(order, 'grossSubtotal', Number(order.subtotal || 0));
			bucket.commission += this.feeSnapshotNumber(order, 'influencerCommission', 0);
			bucket.orders += 1;
			buckets.set(code, bucket);
		}
		return Array.from(buckets.values()).map((bucket) => this.roundSummary(bucket));
	}

	private async ensureOrganizationAccess(organizationId: string, user: SalesUser) {
		if (!organizationId) throw new BadRequestException('Organization is required');
		const organization = await this.organizationsRepository.findOne({ where: { id: organizationId } });
		if (!organization) throw new NotFoundException('Organization not found');
		if (this.isAdminRole(user.role) || organization.ownerUserId === user.id) return organization;
		const membership = await this.organizationMembersRepository.findOne({
			where: {
				organization: { id: organizationId },
				userId: user.id,
				status: 'active',
			},
		});
		if (membership) return organization;
		throw new ForbiddenException('You cannot access this organizer sales data');
	}

	private isAdminRole(role: Role) {
		return [Role.SUPER_ADMIN, Role.PLATFORM_ADMIN, Role.ADMIN].includes(role);
	}

	private adminStripeTransferError(message: string) {
		const lower = message.toLowerCase();
		if (lower.includes('automatically being paid out') || lower.includes('manual payouts')) {
			return `Stripe rejected this transfer because automatic bank payouts are locking available funds. Switch to Manual Payouts in Stripe Dashboard (dashboard.stripe.com/account/payouts) and retry. Stripe reason: ${message}`;
		}
		if (lower.includes('insufficient funds') || lower.includes('balance is too low')) {
			return `Stripe balance is not enough to pay this withdrawal yet. Wait for pending card balance to settle or fund your Stripe account, then retry. Stripe reason: ${message}`;
		}
		return message || 'Stripe transfer failed. Please review the payout and try again.';
	}

	private userFacingPayoutDelayMessage(message: string) {
		const lower = message.toLowerCase();
		if (lower.includes('insufficient funds') || lower.includes('balance is too low') || lower.includes('stripe')) {
			return 'Your payout is taking a little longer than expected. Our finance team has been notified and will complete it as soon as funds are available.';
		}
		return 'Your payout could not be completed yet. Our finance team has been notified and will review it.';
	}

	private async notifyAdmins(subject: string, options: Parameters<NotificationsService['buildBrandedEmail']>[0]) {
		const admins = await this.usersRepository.find({
			where: { role: In([Role.SUPER_ADMIN, Role.PLATFORM_ADMIN, Role.ADMIN]), isActive: true },
		});
		await Promise.allSettled(
			admins
				.map((admin) => admin.email)
				.filter(Boolean)
				.map((email) => this.notificationsService.queueEmail(email, subject, this.notificationsService.buildBrandedEmail(options))),
		);
	}

	private async notifyOrganizer(
		organization: OrganizationEntity | undefined,
		fallbackEmail: string | undefined | null,
		subject: string,
		options: Parameters<NotificationsService['buildBrandedEmail']>[0],
	) {
		const email = fallbackEmail || organization?.contactEmail || await this.getOrganizationOwnerEmail(organization);
		if (!email) return;
		await this.notificationsService.queueEmail(email, subject, this.notificationsService.buildBrandedEmail(options));
	}

	private async notifyOrganizerPayoutPaid(request: WithdrawalRequestEntity) {
		await this.notifyOrganizer(request.organization, request.requestedByEmail, 'Your Venue Spice payout has been sent', {
			eyebrow: 'Payout sent',
			title: 'Your payout has been sent',
			greeting: `Hello ${request.organization?.name || 'there'},`,
			intro: `Your payout of ${this.formatMoney(Number(request.netAmount ?? request.amount), request.currency)} has been sent.`,
			rows: [
				{ label: 'Amount sent', value: this.formatMoney(Number(request.netAmount ?? request.amount), request.currency) },
				...(Number(request.feeAmount || 0) > 0 ? [{ label: 'Venue Spice fee', value: this.formatMoney(Number(request.feeAmount), request.currency) }] : []),
				{ label: 'Status', value: 'Paid' },
				{ label: request.stripePayoutId ? 'Stripe payout' : 'Stripe transfer', value: request.stripePayoutId || request.stripeTransferId || 'Processed' },
			],
		});
	}

	private async getOrganizationOwnerEmail(organization?: OrganizationEntity) {
		if (!organization?.ownerUserId) return null;
		const owner = await this.usersRepository.findOne({ where: { id: organization.ownerUserId } });
		return owner?.email || null;
	}

	private webUrl(path: string) {
		return `${this.configService.get<string>('FRONTEND_URL', 'https://venuespice.com')}${path}`;
	}

	private adminUrl(path: string) {
		return `${this.configService.get<string>('ADMIN_URL', 'https://admin.venuespice.com')}${path}`;
	}

	private getMinimumWithdrawalAmount() {
		const value = Number(this.configService.get<string>('MIN_WITHDRAWAL_AMOUNT', '10'));
		return Number.isFinite(value) && value > 0 ? this.roundMoney(value) : 10;
	}

	private formatMoney(amount: number, currency: string) {
		return `${currency.toUpperCase()} ${this.roundMoney(amount).toFixed(2)}`;
	}

	private emptySummary() {
		return this.buildSummaryFromOrders([]).summary;
	}

	private emptyLineSummary(id: string, name: string, kind: SalesLine['kind']) {
		return this.roundSummary({
			id,
			name,
			kind,
			quantity: 0,
			gross: 0,
			discount: 0,
			influencerCommission: 0,
			venueSpiceFee: 0,
			processingFee: 0,
			organizerNet: 0,
			currency: 'USD',
		});
	}

	private feeSnapshotNumber(order: TicketOrderEntity, key: string, fallback: number) {
		const numeric = Number(order.feeSnapshot?.[key]);
		return Number.isFinite(numeric) ? numeric : fallback;
	}

	private feeSnapshotString(order: TicketOrderEntity, key: string) {
		const value = order.feeSnapshot?.[key];
		return typeof value === 'string' ? value : null;
	}

	private sum<T>(items: T[], getValue: (item: T) => number) {
		return this.roundMoney(items.reduce((total, item) => total + Number(getValue(item) || 0), 0));
	}

	private roundSummary<T extends Record<string, unknown>>(record: T) {
		const next = { ...record };
		for (const key of ['gross', 'buyerPaid', 'tax', 'discount', 'discounts', 'commission', 'influencerCommission', 'venueSpiceFee', 'venueSpiceFees', 'processingFee', 'processingFees', 'organizerNet', 'refunds', 'refundedNet']) {
			if (key in next) {
				next[key as keyof T] = this.roundMoney(Number(next[key] || 0)) as T[keyof T];
			}
		}
		return next;
	}

	private roundMoney(value: number) {
		return Math.round((Number(value) || 0) * 100) / 100;
	}

	private toIso(value?: Date | string | null) {
		if (!value) return null;
		const date = new Date(value);
		return Number.isNaN(date.getTime()) ? null : date.toISOString();
	}
}
