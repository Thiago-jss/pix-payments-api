import { INestApplication, VersioningType } from '@nestjs/common';
import { BodyParserErrorFilter } from './http/body-parser-error.filter.js';
import { setupOpenApi } from './openapi.js';

/** HTTP bootstrap shared by main.ts and the HTTP tests. */
export function configureApp(app: INestApplication): void {
  // Both must be set before the OpenAPI document is generated.
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.useGlobalFilters(new BodyParserErrorFilter(app.getHttpAdapter()));
  setupOpenApi(app);
}
