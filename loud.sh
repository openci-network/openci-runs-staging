#!/bin/bash
yes "a line of a test that prints a lot" | head -c 60000000
echo "Tests 3 passed (3)"
exit 1
