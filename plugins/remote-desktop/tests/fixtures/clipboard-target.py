import sys
from pathlib import Path
from tkinter import Text, Tk

output = Path(sys.argv[1])
root = Tk()
root.geometry('420x170+30+40')
editor = Text(root)
editor.pack(expand=True, fill='both')


def capture(_event):
    if editor.edit_modified():
        output.write_text(editor.get('1.0', 'end-1c'), encoding='utf-8')
        editor.edit_modified(False)
        root.after_idle(root.destroy)


editor.bind('<<Modified>>', capture)
root.update()
editor.focus_force()
output.with_suffix('.ready').touch()
root.after(20000, root.destroy)
root.mainloop()
output.with_suffix('.closed').touch()
