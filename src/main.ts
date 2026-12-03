import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';

const app = await NestFactory.create(AppModule);
app.enableShutdownHooks();
configureApp(app);
await app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
