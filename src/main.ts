import { DataSource } from 'typeorm';
import { repairAlbooby10 } from './repairs/albooby10';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ExpressAdapter } from '@bull-board/express';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { createBullBoard } from '@bull-board/api';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { AppModule } from './app.module';
import * as bodyParser from 'body-parser';
import * as express from 'express';
import { join } from 'path';
import type { Request, Response, NextFunction } from 'express';

async function bootstrap() {
	const app = await NestFactory.create(AppModule, { rawBody: true });
	const configService = app.get(ConfigService);
	const repairMode = configService.get<string>('REPAIR_ALBOOBY10', 'off');
	if (repairMode !== 'off') {
		try {
			Logger.log(await repairAlbooby10(app.get(DataSource), repairMode), 'ALBOOBY10 repair');
		} catch (error) {
			Logger.error('Repair rolled back or could not be verified; check the audit log before retrying. ' + (error instanceof Error ? error.message : 'Database error'), 'ALBOOBY10 repair');
		}
	}
	const apiPrefix = configService.get<string>('API_PREFIX', 'api');
	const trustedProxyHops = Number(configService.get<string>('AUTH_TRUST_PROXY_HOPS', '0'));
	if (!Number.isInteger(trustedProxyHops) || trustedProxyHops < 0 || trustedProxyHops > 5) throw new Error('AUTH_TRUST_PROXY_HOPS must be an integer between 0 and 5');
	if (trustedProxyHops) app.getHttpAdapter().getInstance().set('trust proxy', trustedProxyHops);

	// Enable CORS properly
	app.enableCors({
		origin: true,
		credentials: true,
		methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
		allowedHeaders: ['Content-Type', 'Authorization'],
	});

	// Increase body parser limits for large file uploads
	// app.use(bodyParser.json({ limit: '50mb' }));
	// app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));

	// ✅ NUCLEAR FIX: Skip JSON parser completely for multipart requests
	// app.use((req: Request, res: Response, next: NextFunction) => {
	// 	if (req.headers['content-type']?.startsWith('multipart/form-data')) {
	// 		// Remove the body property so NO PARSER WILL RUN
	// 		delete req.body;
	// 	}
	// 	next();
	// });

	// Serve uploads statically - MUST BE BEFORE GLOBAL API PREFIX
	app.use('/uploads', express.static(join(process.cwd(), 'uploads')));
	// Elastic Beanstalk's default target-group health check requests GET /.
	app.use((req: Request, res: Response, next: NextFunction) => {
		if (req.method === 'GET' && req.path === '/') return res.status(200).json({ success: true, message: 'API is running' });
		next();
	});

	// Global validation
	app.useGlobalPipes(
		new ValidationPipe({
			whitelist: true,
			transform: true,
			forbidNonWhitelisted: true,
			// skipUndefinedProperties: true,
			// skipMissingProperties: true,
			// validateCustomDecorators: true,
		}),
	);

	app.setGlobalPrefix(apiPrefix);

	// Swagger
	const swaggerConfig = new DocumentBuilder()
		.setTitle('Venue Spice API')
		.setDescription(
			'APIs for organizations, events, ticket orders, referrals, Stripe checkout, uploads, queues, and admin operations.',
		)
		.setVersion('2.0.0')
		.addBearerAuth()
		.build();

	const document = SwaggerModule.createDocument(app, swaggerConfig);
	SwaggerModule.setup('docs', app, document);

	// Bull Board
	const serverAdapter = new ExpressAdapter();
	serverAdapter.setBasePath(`/${apiPrefix}/queues`);

	const notificationsQueue = app.get(getQueueToken('notifications')) as Queue;

	createBullBoard({
		queues: [new BullMQAdapter(notificationsQueue)],
		serverAdapter,
	});

	app.use(`/${apiPrefix}/queues`, serverAdapter.getRouter());

	await app.listen(configService.get<number>('PORT', 4000));
}

bootstrap();
