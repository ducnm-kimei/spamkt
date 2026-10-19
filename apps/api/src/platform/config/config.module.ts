// Nest wiring of the runtime configuration. The configuration is loaded and validated once, before
// Nest starts (main.ts or a test), and provided as a value: nothing in the container reads the env.
import { type DynamicModule, Global, Inject, Module } from '@nestjs/common';
import type { ApiConfig } from './environment.js';

export const API_CONFIG = Symbol('API_CONFIG');

/** Constructor-parameter decorator: `constructor(@InjectApiConfig() config: ApiConfig)`. */
export const InjectApiConfig = (): ParameterDecorator => Inject(API_CONFIG);

@Global()
@Module({})
export class ApiConfigModule {
  static forRoot(config: ApiConfig): DynamicModule {
    // Frozen in place (not copied: a copy would drop the password redaction of loadApiConfig) so
    // no provider can change settings another one already read.
    Object.freeze(config.database);
    const value = Object.freeze(config);
    return {
      module: ApiConfigModule,
      providers: [{ provide: API_CONFIG, useValue: value }],
      exports: [API_CONFIG],
    };
  }
}
