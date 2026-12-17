package main

import (
	"encoding/json"
	"log"
	"net/http"
	"os"
	"sync"
)

var (
	mu1     sync.Mutex // guards the balances
	mu2     sync.Mutex // guards the journal
	balance = map[string]int64{}
	entries int
)

func transfer(from, to string, cents int64) {
	mu1.Lock()
	defer mu1.Unlock()
	mu2.Lock()
	defer mu2.Unlock()
	balance[from] -= cents
	balance[to] += cents
	entries++
}

func audit() {
	mu2.Lock()
	defer mu2.Unlock()
	mu1.Lock()
	defer mu1.Unlock()
	log.Printf("%d accounts, %d journal lines", len(balance), entries)
}

func notify(urls []string) {
	for _, url := range urls {
		go func(u string) {
			resp, err := http.Get(u)
			if err != nil {
				log.Print(err)
				return
			}
			resp.Body.Close()
		}(url)
	}
}

func main() {
	http.HandleFunc("/balance", func(w http.ResponseWriter, r *http.Request) {
		mu1.Lock()
		defer mu1.Unlock()
		json.NewEncoder(w).Encode(balance)
	})
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	log.Fatal(http.ListenAndServe(":"+port, nil))
}
