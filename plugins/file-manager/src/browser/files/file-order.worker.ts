import { orderedFileIndices, type FileSortKeys } from './file-order';

self.onmessage = ({ data }: MessageEvent<FileSortKeys>) => {
	const order = orderedFileIndices(data);
	self.postMessage(order, { transfer: [order.buffer] });
};
