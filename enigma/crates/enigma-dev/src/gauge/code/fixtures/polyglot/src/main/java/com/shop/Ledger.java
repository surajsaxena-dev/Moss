package com.shop;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class Ledger {
    private final Object balances = new Object();
    private final Object journal = new Object();
    private final ExecutorService workers = Executors.newCachedThreadPool();
    private final HttpClient http =
            HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    private long total;
    private int entries;

    public void transfer(long cents) {
        synchronized (balances) {
            total -= cents;
            synchronized (journal) {
                entries++;
            }
        }
    }

    public void refund(long cents) {
        synchronized (journal) {
            entries++;
            synchronized (balances) {
                total += cents;
            }
        }
    }

    public void settle(long cents) {
        workers.submit(() -> send(cents));
    }

    private void send(long cents) {
        HttpRequest request = HttpRequest.newBuilder()
                .uri(URI.create(System.getenv("BANK_URL") + "/payouts"))
                .POST(HttpRequest.BodyPublishers.ofString(Long.toString(cents)))
                .build();
        try {
            http.send(request, HttpResponse.BodyHandlers.discarding());
        } catch (java.io.IOException | InterruptedException e) {
            throw new IllegalStateException("The payout failed.", e);
        }
    }
}
