#!/usr/bin/python3
"""Confirm viewer requests on KDE. No viewer credential passes through this service."""

import re
import subprocess

# The socket lives inside the private review container. It has no TCP listener.
bridge = r"""
const fs = require('node:fs'), net = require('node:net'), readline = require('node:readline')
const path = '/data/desktop-approval.sock'
process.umask(0o077)
if(fs.existsSync(path)) {
  if(!fs.lstatSync(path).isSocket()) process.exit(1)
  fs.unlinkSync(path)
}
let waiting
const input = readline.createInterface({input:process.stdin})
input.on('close',()=>process.exit(0))
input.on('line',line=>{
  if(waiting && line.endsWith(' '+waiting.number)){
    waiting.socket.end(line+'\n')
    waiting=null
  }
})
net.createServer(socket=>{
  socket.on('error',()=>socket.destroy())
  socket.setTimeout(72000,()=>socket.destroy())
  socket.once('data',buf=>{
    const n=buf.toString().trim()
    if(waiting || !/^[0-9]{6}$/.test(n))return socket.destroy()
    waiting={number:n,socket}
    socket.on('close',()=>{if(waiting?.socket===socket)waiting=null})
    process.stdout.write(n+'\n')
  })
}).listen(path)
"""


def confirm(number):
    prompt = (
        "Allow this browser to read local agent conversations for 12 hours?\n\n"
        f"Approve only if you requested sign-in and the browser shows {number}."
    )
    try:
        result = subprocess.run(
            [
                "/usr/bin/kdialog",
                "--title",
                "Observe AI · Viewer sign-in",
                "--yes-label",
                "Allow viewer",
                "--no-label",
                "Deny",
                "--warningyesno",
                prompt,
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            timeout=65,
        )
        return result.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


if __name__ == "__main__":
    with subprocess.Popen(
        ["/usr/bin/podman", "exec", "-i", "observe-ai-review", "node", "-e", bridge],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    ) as child:
        for line in child.stdout:
            number = line.strip()
            if not re.fullmatch("[0-9]{6}", number):
                break
            decision = "allow" if confirm(number) else "deny"
            child.stdin.write(decision + " " + number + "\n")
            child.stdin.flush()
