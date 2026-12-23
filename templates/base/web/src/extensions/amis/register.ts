import { registerRenderer } from 'amis';
import { ProcessStateSummaryRenderer } from './ProcessStateSummary';

// Amis JSON 里写 "type": "process-state-summary" 时，用这个 React 组件渲染。
// 它是模板页里真实可见的自定义组件，区别于模板覆盖不了时使用的整页 React 扩展。
registerRenderer({
  type: 'process-state-summary',
  component: ProcessStateSummaryRenderer as never,
});
