"""The ledger of the shop: money moves between accounts."""

import logging
import threading
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

log = logging.getLogger("ledger")
lock_a = threading.Lock()  # guards the balances
lock_b = threading.Lock()  # guards the journal

settlements = ThreadPoolExecutor(max_workers=8)


@dataclass
class Account:
    id: str
    balance_cents: int = 0


def write_journal(text: str) -> None:
    """Add one line to the journal. Call it while you hold lock_b."""
    log.info(text)


def transfer(source: Account, target: Account, cents: int) -> None:
    """Move money from one account to another."""
    with lock_a:
        source.balance_cents -= cents
        with lock_b:
            target.balance_cents += cents
            write_journal(f"transfer {cents} from {source.id} to {target.id}")


def settle(account: Account) -> None:
    """Send the balance of an account to the bank, in the background."""
    settlements.submit(send_to_bank, account.id, account.balance_cents)


def send_to_bank(account_id: str, cents: int) -> None:
    """Ask the bank to pay out the balance."""
    log.info("settle %s cents for %s", cents, account_id)


# A refund writes the journal first. Then the journal shows each refund,
# also when the money cannot move. The shop checks the journal at the end
# of each day.
def refund(order_id: str, customer: Account, shop: Account, cents: int) -> None:
    """Give the money of an order back to the customer."""
    with lock_b:
        write_journal(f"refund {cents} for order {order_id}")
        with lock_a:
            shop.balance_cents -= cents
            customer.balance_cents += cents
