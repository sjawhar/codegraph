/**
 * Capture tests for the c4 channel evaluators of channel-jvm.ts (INFRA-6812 R9,
 * D6, PR c4; wave B tests 1a-1d, tail-synthesis-harness.ts). Each fixture's
 * meeting edit renames a method inside an existing channel, so it creates no
 * channel: each pass names a creating edit for test 1d, a site of a new channel.
 */
import { describeTailPassCapture } from './tail-synthesis-harness';

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

describeTailPassCapture('springEdges', {
  creatingEdit: {
    'shop/OrderService.java': lines(
      'package shop;',
      'import org.springframework.context.ApplicationEventPublisher;',
      'class OrderService {',
      '    private ApplicationEventPublisher publisher;',
      '    void ship() {',
      '        publisher.publishEvent(new OrderShippedEvent());',
      '    }',
      '    void refund() {',
      '        publisher.publishEvent(new RefundIssuedEvent());',
      '    }',
      '}',
    ),
    'shop/RefundListener.java': lines(
      'package shop;',
      'import org.springframework.context.event.EventListener;',
      'class RefundListener {',
      '    @EventListener',
      '    public void onRefund(RefundIssuedEvent event) { }',
      '}',
    ),
  },
});
