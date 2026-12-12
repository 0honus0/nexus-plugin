"""A private Xvfb test window. Input changes its color for the RDP client."""

from Xlib import X, display

connection = display.Display()
screen = connection.screen()
window = screen.root.create_window(
    0, 0, screen.width_in_pixels, screen.height_in_pixels, 0, screen.root_depth,
    X.InputOutput, X.CopyFromParent,
    background_pixel=0x2679BA,
    event_mask=X.ButtonPressMask | X.KeyPressMask,
)
window.map()
window.set_input_focus(X.RevertToParent, X.CurrentTime)
connection.sync()

while True:
    event = connection.next_event()
    if event.type == X.ButtonPress and event.detail == 1:
        color = 0x29BA44
    elif event.type == X.KeyPress:
        color = 0xBA5629
    else:
        continue
    window.change_attributes(background_pixel=color)
    window.clear_area()
    connection.flush()
