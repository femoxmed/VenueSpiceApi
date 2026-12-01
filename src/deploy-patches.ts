import * as dotenv from 'dotenv';
import { DataSource } from 'typeorm';

dotenv.config();

function isEnabled(value?: string | boolean | number | null) {
	return ['true', '1', 'yes', 'require', 'required'].includes(
		String(value ?? '').trim().toLowerCase(),
	);
}

async function runDeployPatches() {
	console.log('[deploy-patch] Initializing database connection for deploy patches...');
	const dataSource = new DataSource({
		type: 'postgres',
		host: process.env.DB_HOST || 'localhost',
		port: Number(process.env.DB_PORT || 5432),
		username: process.env.DB_USERNAME || 'postgres',
		password: process.env.DB_PASSWORD || 'postgres',
		database: process.env.DB_NAME || 'aquzera',
		ssl: isEnabled(process.env.DB_SSL || process.env.DATABASE_SSL || process.env.PGSSLMODE)
			? {
					rejectUnauthorized: isEnabled(process.env.DB_SSL_REJECT_UNAUTHORIZED),
				}
			: false,
		synchronize: false,
		logging: false,
	});

	await dataSource.initialize();
	console.log('[deploy-patch] Connected to database.');

	const queryRunner = dataSource.createQueryRunner();
	await queryRunner.connect();

	try {
		console.log('[deploy-patch] Running idempotent refund consolidation and balance sync for OS Entertainer & Olushegzy...');
		await queryRunner.startTransaction();

		// 1. Consolidate Gianni Hill & Liberty Cromwell refunds + ledger entries (if organization exists on this database)
		await queryRunner.query(`
			DO $$
			BEGIN
				IF EXISTS (SELECT 1 FROM organizations WHERE id = '60887668-bc26-4043-942a-0812d3f84a86') THEN
					-- 1a. Consolidate Gianni Hill duplicate partial refunds into 1 full refund ($142.39 buyer / -$132.00 organizer net)
					DELETE FROM refund_requests
					WHERE id = '998e2f7b-0169-498b-96e3-296e63f1ec38'
					  AND order_id = 'a77310fb-0d32-4c37-ad8b-a97acce0346a';

					UPDATE refund_requests
					SET amount = 142.39,
					    policy_snapshot = '{"method":"stripe","refundType":"full","taxPortion":12,"evidenceUrl":null,"refundAmount":142.39,"refundedFees":10.39,"refundedSubtotal":132,"externalReference":"pm_1USGkDLMkRXz4kJQsutrDb2s, #3378-4720","isExternalReconciliation":true}'::jsonb,
					    provider_payload = jsonb_set(
					    	COALESCE(provider_payload, '{}'::jsonb),
					    	'{externalRefund}',
					    	COALESCE(provider_payload->'externalRefund', '{}'::jsonb) || '{"amount":142.39,"refundType":"full","mergedPartialRefundId":"998e2f7b-0169-498b-96e3-296e63f1ec38","mergedReferences":["pm_1URFDtLMkRXz4kJQpEWgbsGJ","po_1UcwsSLMkRXz4kJQ3AmoGpUQ","pm_1USGkDLMkRXz4kJQsutrDb2s","#3378-4720"]}'::jsonb
					    ),
					    updated_at = NOW()
					WHERE id = 'c45bf1a0-6f88-4d5c-82a4-37518cf2a454'
					  AND order_id = 'a77310fb-0d32-4c37-ad8b-a97acce0346a';

					DELETE FROM financial_ledger_entries
					WHERE idempotency_key = 'manual-refund-ledger:998e2f7b-0169-498b-96e3-296e63f1ec38'
					   OR ("orderId" = 'a77310fb-0d32-4c37-ad8b-a97acce0346a' AND type = 'refund' AND idempotency_key != 'ticket-order:a77310fb-0d32-4c37-ad8b-a97acce0346a:refund');

					UPDATE financial_ledger_entries
					SET status = 'reversed',
					    updated_at = NOW()
					WHERE "orderId" = 'a77310fb-0d32-4c37-ad8b-a97acce0346a'
					  AND type = 'organizer_net'
					  AND status != 'reversed';

					INSERT INTO financial_ledger_entries (
						id,
						idempotency_key,
						"organizationId",
						"eventId",
						"orderId",
						type,
						status,
						amount,
						currency,
						available_at,
						metadata,
						created_at,
						updated_at
					)
					VALUES (
						gen_random_uuid(),
						'ticket-order:a77310fb-0d32-4c37-ad8b-a97acce0346a:refund',
						'60887668-bc26-4043-942a-0812d3f84a86',
						'5304d164-5a79-479e-b6bd-2dff556daeeb',
						'a77310fb-0d32-4c37-ad8b-a97acce0346a',
						'refund',
						'reversed',
						-132.00,
						'USD',
						NOW(),
						'{"refundRequestId":"c45bf1a0-6f88-4d5c-82a4-37518cf2a454","isFullRefund":true,"reconciliationMethod":"stripe"}'::jsonb,
						NOW(),
						NOW()
					)
					ON CONFLICT (idempotency_key) DO UPDATE
					SET amount = -132.00,
					    status = 'reversed',
					    "eventId" = COALESCE(financial_ledger_entries."eventId", '5304d164-5a79-479e-b6bd-2dff556daeeb'),
					    updated_at = NOW();

					-- 1b. Update Liberty Cromwell partial refund to deduct exact $60.00 ticket price (leaving $6.00 unrefunded organizer tax)
					UPDATE refund_requests
					SET amount = 60.00,
					    policy_snapshot = '{"method":"stripe","refundType":"partial","taxPortion":0,"evidenceUrl":null,"refundAmount":60,"refundedFees":0,"refundedSubtotal":60,"externalReference":"pm_1USGkDLMkRXz4kJQsutrDb2s","isExternalReconciliation":true}'::jsonb,
					    updated_at = NOW()
					WHERE id = '2a92a3cc-f4a4-49fd-a2ce-ed8bfad713c5'
					  AND order_id = '6ead14df-dd08-44d4-9167-d5bfa38cdbca';

					INSERT INTO financial_ledger_entries (
						id,
						idempotency_key,
						"organizationId",
						"eventId",
						"orderId",
						type,
						status,
						amount,
						currency,
						available_at,
						metadata,
						created_at,
						updated_at
					)
					VALUES (
						gen_random_uuid(),
						'manual-refund-ledger:2a92a3cc-f4a4-49fd-a2ce-ed8bfad713c5',
						'60887668-bc26-4043-942a-0812d3f84a86',
						'5304d164-5a79-479e-b6bd-2dff556daeeb',
						'6ead14df-dd08-44d4-9167-d5bfa38cdbca',
						'refund',
						'reversed',
						-60.00,
						'USD',
						NOW(),
						'{"refundRequestId":"2a92a3cc-f4a4-49fd-a2ce-ed8bfad713c5","customerEmail":"libertycromwell06@gmail.com","refundAmount":60.00,"deductedOrganizerNet":60.00,"reconciliationMethod":"stripe","stripeReference":"pm_1USGkDLMkRXz4kJQsutrDb2s","reason":"Deduct exact ticket price ($60.00) for partial Stripe refund","isManualReconciliationLedgerSync":true}'::jsonb,
						NOW(),
						NOW()
					)
					ON CONFLICT (idempotency_key) DO UPDATE
					SET amount = -60.00,
					    "eventId" = COALESCE(financial_ledger_entries."eventId", '5304d164-5a79-479e-b6bd-2dff556daeeb'),
					    metadata = EXCLUDED.metadata,
					    updated_at = NOW();
				END IF;
			END $$;
		`);

		// 2. Adjust Liberty Cromwell organizer_net entry to remaining $6.00 (unrefunded organizer tax)
		console.log('[deploy-patch] Adjusting Liberty Cromwell organizer_net entry to $6.00...');
		const updateResult = await queryRunner.query(`
			UPDATE financial_ledger_entries
			SET amount = 6.00,
			    updated_at = NOW()
			WHERE (
				idempotency_key = 'ticket-order:6ead14df-dd08-44d4-9167-d5bfa38cdbca:organizer_net'
				OR ("orderId" = '6ead14df-dd08-44d4-9167-d5bfa38cdbca' AND type = 'organizer_net')
			)
			AND status IN ('pending', 'available')
			AND amount > 6.00;
		`);
		console.log('[deploy-patch] Updated organizer_net entries count:', updateResult);

		// 3. Invalidate refunded ticket
		await queryRunner.query(`
			UPDATE issued_tickets
			SET status = 'refunded'
			WHERE id = '539307bb-7e52-4faa-9304-72defb56f3b9'
			  AND status = 'valid';
		`);

		// 3b. Guarantee Falling for the Vibes ledger matches canonical paid orders - partial refunds ($4,287.00)
		await queryRunner.query(`
			DO $$
			DECLARE
				v_paid_orders_net numeric;
				v_partial_refunds_net numeric;
				v_expected_net numeric;
				v_ledger_net numeric;
				v_diff numeric;
			BEGIN
				IF EXISTS (SELECT 1 FROM organizations WHERE id = '60887668-bc26-4043-942a-0812d3f84a86')
				   AND NOT EXISTS (
					   SELECT 1 FROM financial_ledger_entries
					   WHERE idempotency_key = 'deploy-patch-balance-sync:5304d164-5a79-479e-b6bd-2dff556daeeb'
				   ) THEN
					SELECT COALESCE(SUM(o.organizer_net), 0)
					INTO v_paid_orders_net
					FROM ticket_orders o
					WHERE o."organizationId" = '60887668-bc26-4043-942a-0812d3f84a86'
					  AND o."eventId" = '5304d164-5a79-479e-b6bd-2dff556daeeb'
					  AND o.status = 'paid';

					SELECT COALESCE(SUM(
						LEAST(
							o.organizer_net,
							GREATEST(
								0,
								CASE
									WHEN r.policy_snapshot->>'refundedSubtotal' IS NOT NULL
									THEN (r.policy_snapshot->>'refundedSubtotal')::numeric + CASE WHEN o.tax_provider = 'organizer' AND r.policy_snapshot ? 'refundComponents' THEN COALESCE((r.policy_snapshot->>'taxPortion')::numeric, 0) ELSE 0 END
									ELSE COALESCE(r.amount, 0)
								END
							)
						)
					), 0)
					INTO v_partial_refunds_net
					FROM refund_requests r
					JOIN ticket_orders o ON o.id::text = r.order_id
					WHERE o."organizationId" = '60887668-bc26-4043-942a-0812d3f84a86'
					  AND o."eventId" = '5304d164-5a79-479e-b6bd-2dff556daeeb'
					  AND o.status = 'paid'
					  AND r.status IN ('succeeded', 'manually_reconciled');

					v_expected_net := ROUND((v_paid_orders_net - v_partial_refunds_net)::numeric, 2);

					SELECT COALESCE(SUM(amount), 0)
					INTO v_ledger_net
					FROM financial_ledger_entries
					WHERE "organizationId" = '60887668-bc26-4043-942a-0812d3f84a86'
					  AND "eventId" = '5304d164-5a79-479e-b6bd-2dff556daeeb'
					  AND type = 'organizer_net'
					  AND status IN ('pending', 'available', 'paid_out');

					v_diff := ROUND((v_expected_net - v_ledger_net)::numeric, 2);

					IF ABS(v_diff) >= 0.01 THEN
						INSERT INTO financial_ledger_entries (
							id,
							idempotency_key,
							"organizationId",
							"eventId",
							type,
							status,
							amount,
							currency,
							available_at,
							metadata,
							created_at,
							updated_at
						)
						VALUES (
							gen_random_uuid(),
							'deploy-patch-balance-sync:5304d164-5a79-479e-b6bd-2dff556daeeb',
							'60887668-bc26-4043-942a-0812d3f84a86',
							'5304d164-5a79-479e-b6bd-2dff556daeeb',
							'organizer_net',
							'available',
							v_diff,
							'USD',
							NOW(),
							jsonb_build_object(
								'isDeployPatchBalanceSync', true,
								'expectedNet', v_expected_net,
								'previousLedgerNet', v_ledger_net,
								'adjustment', v_diff
							),
							NOW(),
							NOW()
						)
						ON CONFLICT (idempotency_key) DO NOTHING;
					END IF;
				END IF;
			END $$;
		`);

		// 4. Per-event withdrawal attribution and index optimization
		await queryRunner.query(`
			ALTER TABLE withdrawal_requests ADD COLUMN IF NOT EXISTS "eventId" uuid REFERENCES events(id) ON DELETE RESTRICT;
			CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_event_id ON withdrawal_requests("eventId");
			CREATE INDEX IF NOT EXISTS idx_ticket_orders_org_event_status ON ticket_orders ("organizationId", "eventId", status);
			CREATE INDEX IF NOT EXISTS idx_ledger_org_event_status ON financial_ledger_entries ("organizationId", "eventId", status);
		`);
		console.log('[deploy-patch] Ensured withdrawal_requests.eventId and composite indices exist.');

		// 5. Backfill missing ledger entries and eventId on financial_ledger_entries from ticket_orders
		console.log('[deploy-patch] Backfilling missing ledger entries and eventId on financial_ledger_entries...');
		await queryRunner.query(`
			CREATE INDEX IF NOT EXISTS idx_ledger_order_id ON financial_ledger_entries("orderId");

			-- Insert missing organizer_net ledger entries for paid orders
			INSERT INTO financial_ledger_entries (
				id,
				idempotency_key,
				"organizationId",
				"eventId",
				"orderId",
				type,
				status,
				amount,
				currency,
				available_at,
				metadata,
				created_at,
				updated_at
			)
			SELECT
				gen_random_uuid(),
				'ticket-order:' || o.id || ':organizer_net',
				o."organizationId",
				o."eventId",
				o.id,
				'organizer_net',
				CASE
					WHEN (COALESCE(e.ends_at, e.starts_at) IS NOT NULL AND (COALESCE(e.ends_at, e.starts_at) + INTERVAL '12 hours') <= NOW())
					     OR (o.paid_at IS NOT NULL AND o.paid_at + INTERVAL '12 hours' <= NOW())
					THEN 'available'
					ELSE 'pending'
				END,
				COALESCE(o.organizer_net, 0),
				COALESCE(o.currency, 'USD'),
				CASE
					WHEN (COALESCE(e.ends_at, e.starts_at) IS NOT NULL AND (COALESCE(e.ends_at, e.starts_at) + INTERVAL '12 hours') <= NOW())
					THEN NOW()
					WHEN e.ends_at IS NOT NULL THEN e.ends_at + INTERVAL '12 hours'
					WHEN e.starts_at IS NOT NULL THEN e.starts_at + INTERVAL '12 hours'
					ELSE COALESCE(o.paid_at, o.created_at, NOW()) + INTERVAL '12 hours'
				END,
				jsonb_build_object(
					'payoutMode', 'platform_hold',
					'payoutEligible', true,
					'backfilledFromOrders', true
				),
				COALESCE(o.paid_at, o.created_at, NOW()),
				NOW()
			FROM ticket_orders o
			LEFT JOIN events e ON e.id = o."eventId"
			WHERE o.status = 'paid'
			  AND o.organizer_net > 0
			  AND o."organizationId" IS NOT NULL
			  AND NOT EXISTS (
				  SELECT 1 FROM financial_ledger_entries l
				  WHERE l.idempotency_key = 'ticket-order:' || o.id || ':organizer_net'
				     OR (l."orderId" = o.id AND l.type = 'organizer_net')
			  )
			ON CONFLICT (idempotency_key) DO NOTHING;

			-- Also link any existing ledger entries that had eventId IS NULL
			UPDATE financial_ledger_entries l
			SET "eventId" = o."eventId",
			    updated_at = NOW()
			FROM ticket_orders o
			WHERE l."orderId" = o.id
			  AND l."eventId" IS NULL
			  AND o."eventId" IS NOT NULL;

			-- Ensure past events (ended > 12 hours ago) have their pending funds transitioned to available
			UPDATE financial_ledger_entries l
			SET status = 'available',
			    updated_at = NOW()
			FROM events e
			WHERE l."eventId" = e.id
			  AND l.type = 'organizer_net'
			  AND l.status = 'pending'
			  AND (COALESCE(e.ends_at, e.starts_at) + INTERVAL '12 hours') <= NOW();

			-- Ensure refunded orders have their organizer_net ledger entries marked reversed and refund entry present
			UPDATE financial_ledger_entries l
			SET status = 'reversed',
			    updated_at = NOW()
			FROM ticket_orders o
			WHERE l."orderId" = o.id
			  AND o.status = 'refunded'
			  AND l.type = 'organizer_net'
			  AND l.status IN ('pending', 'available');

			INSERT INTO financial_ledger_entries (
				id,
				idempotency_key,
				"organizationId",
				"eventId",
				"orderId",
				type,
				status,
				amount,
				currency,
				available_at,
				metadata,
				created_at,
				updated_at
			)
			SELECT
				gen_random_uuid(),
				'ticket-order:' || o.id || ':refund',
				o."organizationId",
				o."eventId",
				o.id,
				'refund',
				'reversed',
				-COALESCE(o.organizer_net, 0),
				COALESCE(o.currency, 'USD'),
				NOW(),
				'{"backfilledRefundFromOrder":true}'::jsonb,
				NOW(),
				NOW()
			FROM ticket_orders o
			WHERE o.status = 'refunded'
			  AND o.organizer_net > 0
			  AND o."organizationId" IS NOT NULL
			  AND NOT EXISTS (
				  SELECT 1 FROM financial_ledger_entries l
				  WHERE l.idempotency_key = 'ticket-order:' || o.id || ':refund'
			  )
			ON CONFLICT (idempotency_key) DO NOTHING;

			-- Align platform settings with 12 hour hold policy and free standard payouts
			UPDATE platform_settings
			SET value = '0.5'
			WHERE key = 'ORGANIZER_PAYOUT_HOLD_DAYS' AND (value = '3' OR value = '7');

			UPDATE platform_settings
			SET value = '0'
			WHERE key = 'STANDARD_WITHDRAWAL_FEE_PERCENT' AND value = '0.01';
		`);
		console.log('[deploy-patch] Ensured ledger entries backfilled and mature entries transitioned to available.');

		await queryRunner.commitTransaction();
		console.log('[deploy-patch] Successfully completed deploy patches.');
	} catch (error) {
		console.error('[deploy-patch] Error running deploy patches:', error);
		if (queryRunner.isTransactionActive) {
			await queryRunner.rollbackTransaction();
		}
		throw error;
	} finally {
		await queryRunner.release();
		await dataSource.destroy();
		console.log('[deploy-patch] Closed database connection.');
	}
}

runDeployPatches().catch((err) => {
	console.error('[deploy-patch] Fatal error during deploy patches:', err);
	process.exit(1);
});
