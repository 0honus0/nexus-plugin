import type { DefineComponent } from 'vue';

declare const ConnectionEndpoint: DefineComponent<{ host: string; port: number; protocol?: string }>;

export default ConnectionEndpoint;
