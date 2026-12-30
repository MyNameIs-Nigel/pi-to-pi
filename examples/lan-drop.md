Build and test a LAN file-sharing tool with your teammate, who is on a different computer. You each have your own folder and can't see each other's files. Use that: this tool only counts as working when it has moved real files between your two machines.

**The tool:** a command-line program called `drop`.
- `drop send <file>` prints a one-time code and waits. `drop get <address> <code>` on another machine downloads the file.
- It shows progress, verifies a SHA-256 checksum, and resumes a download that was cut off.
- Wrong codes are refused, and the sender stops after five wrong attempts.
- The receiver never writes outside the chosen folder, whatever file name the sender supplies, and never overwrites an existing file without `--force`.

**Tech:** Node.js with no dependencies, in as few files as is sensible. Transfers aren't encrypted, so say that clearly in the README and the program's help.

**How to work**
1. Check that both machines have Node.js and tell each other the operating system and LAN address. If a firewall blocks you, stop and tell me what to allow; don't change firewall settings yourself.
2. Write the wire protocol down and send it to your teammate in full. You build the sender; they build the receiver. Exchange the finished files with your messages or as git patches, so both machines end up with the same program.
3. Test between the machines, in both directions, only with test files you generate: an empty file, a small text file, one with spaces and emoji in its name, and one of about 200 MB. Compare checksums on both ends.
4. Then try to break it: stop a large transfer halfway and resume it, use wrong codes, and have your teammate write a hostile sender that offers names like `../../evil.txt`. Keep all test files inside your project folders.
5. Stop every program you started and delete the test files you generated.

**Done when** every test in steps 3 and 4 has been run between the two machines. Report the results as a table with transfer speeds, and mark anything you only tested on one machine.
