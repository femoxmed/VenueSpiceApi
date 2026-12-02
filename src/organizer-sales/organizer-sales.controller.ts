import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Roles } from '../common/decorators/roles.decorator';
import { Role } from '../common/enums/role.enum';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { OrganizerSalesService } from './organizer-sales.service';

@ApiTags('Organizer Sales')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN, Role.PLATFORM_ADMIN, Role.ADMIN, Role.ORG_ADMIN, Role.ORG_STAFF, Role.USER)
@Controller('organizer-sales')
export class OrganizerSalesController {
	constructor(private readonly organizerSalesService: OrganizerSalesService) {}

	@Get('metrics')
	metrics(
		@Query('organizationId') organizationId: string,
		@Query('eventId') eventId: string | undefined,
		@Req() req: { user: { id: string; role: Role } },
	) {
		return this.organizerSalesService.metrics(organizationId, req.user, eventId);
	}

	@Get('item-breakdown')
	itemBreakdown(
		@Query('organizationId') organizationId: string,
		@Query('eventId') eventId: string | undefined,
		@Req() req: { user: { id: string; role: Role } },
	) {
		return this.organizerSalesService.itemBreakdown(organizationId, req.user, eventId);
	}

	@Get('influencer-breakdown')
	influencerBreakdown(
		@Query('organizationId') organizationId: string,
		@Query('eventId') eventId: string | undefined,
		@Req() req: { user: { id: string; role: Role } },
	) {
		return this.organizerSalesService.influencerBreakdown(organizationId, req.user, eventId);
	}

	@Get('summary')
	summary(
		@Query('organizationId') organizationId: string,
		@Query('eventId') eventId: string | undefined,
		@Req() req: { user: { id: string; role: Role } },
	) {
		return this.organizerSalesService.summary(organizationId, req.user, eventId);
	}

	@Get('orders')
	orders(
		@Query('organizationId') organizationId: string,
		@Query('page') page: string | undefined,
		@Query('pageSize') pageSize: string | undefined,
		@Query('search') search: string | undefined,
		@Query('status') status: string | undefined,
		@Query('eventId') eventId: string | undefined,
		@Req() req: { user: { id: string; role: Role } },
	) {
		return this.organizerSalesService.orders(organizationId, req.user, { page, pageSize, search, status, eventId });
	}

	@Get('orders/:id')
	orderDetail(
		@Param('id') id: string,
		@Query('organizationId') organizationId: string,
		@Req() req: { user: { id: string; role: Role } },
	) {
		return this.organizerSalesService.orderDetail(organizationId, id, req.user);
	}

	@Get('events/:id')
	eventDetail(
		@Param('id') id: string,
		@Query('organizationId') organizationId: string,
		@Req() req: { user: { id: string; role: Role } },
	) {
		return this.organizerSalesService.eventDetail(organizationId, id, req.user);
	}

	@Get('tickets/:id')
	ticketDetail(
		@Param('id') id: string,
		@Query('organizationId') organizationId: string,
		@Query('status') status: string | undefined,
		@Req() req: { user: { id: string; role: Role } },
	) {
		return this.organizerSalesService.ticketDetail(organizationId, id, req.user, { status });
	}

	@Get('merchandise/:id')
	merchandiseDetail(
		@Param('id') id: string,
		@Query('organizationId') organizationId: string,
		@Query('status') status: string | undefined,
		@Req() req: { user: { id: string; role: Role } },
	) {
		return this.organizerSalesService.merchandiseDetail(organizationId, id, req.user, { status });
	}

	@Get('balance')
	balance(
		@Query('organizationId') organizationId: string,
		@Query('eventId') eventId: string | undefined,
		@Req() req: { user: { id: string; role: Role } },
	) {
		return this.organizerSalesService.balance(organizationId, req.user, eventId);
	}

	@Get('withdrawal-requests')
	withdrawalRequests(
		@Query('organizationId') organizationId: string,
		@Query('page') page: string | undefined,
		@Query('pageSize') pageSize: string | undefined,
		@Query('eventId') eventId: string | undefined,
		@Req() req: { user: { id: string; email?: string; role: Role } },
	) {
		return this.organizerSalesService.listWithdrawalRequests(organizationId, req.user, { page, pageSize, eventId });
	}

	@Get('withdrawal-requests/early-preview')
	earlyWithdrawalPreview(
		@Query('organizationId') organizationId: string,
		@Query('amount') amount: string | undefined,
		@Query('eventId') eventId: string | undefined,
		@Req() req: { user: { id: string; email?: string; role: Role } },
	) {
		return this.organizerSalesService.earlyWithdrawalPreview(organizationId, req.user, amount ? Number(amount) : undefined, eventId);
	}

	@Get('withdrawal-requests/preview')
	withdrawalPreview(
		@Query('organizationId') organizationId: string,
		@Query('amount') amount: string,
		@Query('withdrawalType') withdrawalType: 'normal' | 'early' | 'instant' | undefined,
		@Query('eventId') eventId: string | undefined,
		@Req() req: { user: { id: string; email?: string; role: Role } },
	) {
		return this.organizerSalesService.withdrawalPreview(organizationId, req.user, Number(amount), withdrawalType === 'instant' ? 'instant' : withdrawalType === 'early' ? 'early' : 'normal', eventId);
	}

	@Post('withdrawal-requests')
	requestWithdrawal(
		@Query('organizationId') organizationId: string,
		@Body() body: { amount?: number; note?: string; withdrawalType?: 'normal' | 'early' | 'instant'; acceptedEarlyWithdrawalFee?: boolean; previewToken?: string; eventId?: string },
		@Req() req: { user: { id: string; email?: string; role: Role } },
	) {
		return this.organizerSalesService.requestWithdrawal(organizationId, req.user, body);
	}

	@Post('stripe-dashboard-link')
	stripeDashboardLink(
		@Query('organizationId') organizationId: string,
		@Req() req: { user: { id: string; role: Role } },
	) {
		return this.organizerSalesService.createStripeDashboardLink(organizationId, req.user);
	}

	@Post('withdraw')
	withdraw(
		@Query('organizationId') organizationId: string,
		@Body() body: { amount?: number; note?: string },
		@Req() req: { user: { id: string; email?: string; role: Role } },
	) {
		return this.organizerSalesService.requestWithdrawal(organizationId, req.user, body);
	}

	@Get('admin/withdrawal-requests')
	@Roles(Role.SUPER_ADMIN, Role.PLATFORM_ADMIN, Role.ADMIN)
	adminWithdrawalRequests(@Query('status') status?: string) {
		return this.organizerSalesService.listAdminWithdrawalRequests(status);
	}

	@Get('admin/stripe-balance')
	@Roles(Role.SUPER_ADMIN, Role.PLATFORM_ADMIN, Role.ADMIN)
	adminStripeBalance() {
		return this.organizerSalesService.getStripePlatformBalance();
	}

	@Patch('admin/withdrawal-requests/:id/approve')
	@Roles(Role.SUPER_ADMIN, Role.PLATFORM_ADMIN, Role.ADMIN)
	approveWithdrawalRequest(
		@Param('id') id: string,
		@Body() body: { note?: string },
		@Req() req: { user: { id: string; email?: string; role: Role } },
	) {
		return this.organizerSalesService.approveWithdrawalRequest(id, req.user, body);
	}

	@Patch('admin/withdrawal-requests/:id/reject')
	@Roles(Role.SUPER_ADMIN, Role.PLATFORM_ADMIN, Role.ADMIN)
	rejectWithdrawalRequest(
		@Param('id') id: string,
		@Body() body: { note?: string },
		@Req() req: { user: { id: string; email?: string; role: Role } },
	) {
		return this.organizerSalesService.rejectWithdrawalRequest(id, req.user, body);
	}

	@Post('admin/withdrawal-requests/:id/pay')
	@Roles(Role.SUPER_ADMIN, Role.PLATFORM_ADMIN, Role.ADMIN)
	payWithdrawalRequest(
		@Param('id') id: string,
		@Req() req: { user: { id: string; email?: string; role: Role } },
	) {
		return this.organizerSalesService.payWithdrawalRequest(id, req.user);
	}

	@Post('admin/withdrawal-requests/:id/mark-paid')
	@Roles(Role.SUPER_ADMIN, Role.PLATFORM_ADMIN, Role.ADMIN)
	markWithdrawalRequestPaid(
		@Param('id') id: string,
		@Body() body: { reference?: string; method?: string; note?: string; amountPaid?: number },
		@Req() req: { user: { id: string; email?: string; role: Role } },
	) {
		return this.organizerSalesService.markWithdrawalRequestPaid(id, req.user, body);
	}

	@Post('admin/manual-transfers')
	@Roles(Role.SUPER_ADMIN, Role.PLATFORM_ADMIN, Role.ADMIN)
	recordAdminManualTransfer(
		@Body() body: {
			organizationId: string;
			eventId?: string;
			amount: number;
			method?: string;
			reference?: string;
			note?: string;
			allowPending?: boolean;
		},
		@Req() req: { user: { id: string; email?: string; role: Role } },
	) {
		return this.organizerSalesService.recordAdminManualTransfer(req.user, body);
	}

	@Get('admin/organizations/:id/reconciliation')
	@Roles(Role.SUPER_ADMIN, Role.PLATFORM_ADMIN, Role.ADMIN)
	inspectOrganizationReconciliation(@Param('id') id: string) {
		return this.organizerSalesService.inspectOrganizationBalanceReconciliation(id);
	}

	@Post('admin/organizations/:id/reconcile')
	@Roles(Role.SUPER_ADMIN, Role.PLATFORM_ADMIN, Role.ADMIN)
	applyOrganizationReconciliation(
		@Param('id') id: string,
		@Body() body: { note: string; overrideAmount?: number },
		@Req() req: { user: { id: string; email?: string; role: Role } },
	) {
		return this.organizerSalesService.applyOrganizationBalanceReconciliation(id, req.user, body);
	}

	@Get('admin/users/:id/reconciliation')
	@Roles(Role.SUPER_ADMIN, Role.PLATFORM_ADMIN, Role.ADMIN)
	inspectUserReconciliation(@Param('id') id: string) {
		return this.organizerSalesService.inspectUserBalanceReconciliation(id);
	}

	@Post('admin/users/:id/reconcile')
	@Roles(Role.SUPER_ADMIN, Role.PLATFORM_ADMIN, Role.ADMIN)
	applyUserReconciliation(
		@Param('id') id: string,
		@Body() body: { note: string; organizationId?: string; overrideAmount?: number },
		@Req() req: { user: { id: string; email?: string; role: Role } },
	) {
		return this.organizerSalesService.applyUserBalanceReconciliation(id, req.user, body);
	}
}
