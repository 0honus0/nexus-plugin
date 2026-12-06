import type { DefineComponent } from 'vue';

declare const ConnectionEndpoint: DefineComponent<{ host: string; port: number }>;

export default ConnectionEndpoint;
