import type { RemotePoint } from './remoteInput';

type Controller = {
  button(button: 'left', down: boolean, point: RemotePoint): boolean;
  pointer(point: RemotePoint): boolean;
};

/** A quick tap commits on release. A drag starts at its original point, while
 * the second finger may still claim an uncommitted touch for local zoom. */
export function remoteTouchInteraction(
  controller: Controller,
  cursor: { current: RemotePoint },
) {
  let origin: RemotePoint | null = null;
  let pressed = false;
  let hold: ReturnType<typeof setTimeout> | undefined;
  function press() {
    clearTimeout(hold);
    if (origin && !pressed) {
      pressed = controller.button('left', true, origin);
      if (!pressed) origin = null;
    }
  }
  function cancel() {
    clearTimeout(hold);
    if (pressed) controller.button('left', false, cursor.current);
    origin = null;
    pressed = false;
  }
  return {
    onStart(point: RemotePoint) {
      cancel();
      origin = cursor.current = point;
      hold = setTimeout(press, 100);
    },
    onMove(point: RemotePoint | null) {
      if (!origin || !point) return;
      if (!pressed && Math.hypot(point.x - origin.x, point.y - origin.y) < 0.006) return;
      press();
      cursor.current = point;
      if (pressed) controller.pointer(point);
    },
    onEnd() {
      press();
      cancel();
    },
    onCancel: cancel,
  };
}
