//! The local cloud: the emulators that run on this Mac in Docker, one for each cloud. People see
//! them by their cloud ("Local AWS"); only the image names keep the name of their maker.
//!
//! The images have a fixed version, never "latest". The versions below are the newest stable
//! tags that exist on Docker Hub, checked on 2026-12-16 (each tag answers on
//! `https://hub.docker.com/v2/repositories/floci/<image>/tags/<tag>`, and `docker manifest
//! inspect` lists linux/amd64 and linux/arm64 for each). The tag "latest" of each image has the
//! same digest as its tag below on that day.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Emulator {
    pub provider: &'static str,
    /// The cloud, for people: "AWS", "Google Cloud".
    pub label: &'static str,
    /// The emulator, for people: "Local AWS", "Local Azure".
    pub name: &'static str,
    /// The service name in compose.local.yml.
    pub service: &'static str,
    pub image: &'static str,
    pub tag: &'static str,
    pub port: u16,
    pub offers: &'static str,
    /// The services of the cloud that start containers of their own, and need the Docker socket.
    pub heavy: &'static str,
    /// True when the emulator serves a console at `/_floci/ui`. Checked on 2026-12-16: floci 2.7.0 and
    /// floci-az 0.20.0 answer 200 there; floci-gcp 0.16.0 and floci-oci 0.9.0 answer 404.
    pub console: bool,
}

pub const EMULATORS: [Emulator; 4] = [
    Emulator {
        provider: "aws",
        label: "AWS",
        name: "Local AWS",
        service: "aws",
        image: "floci/floci",
        tag: "2.7.0",
        port: 4566,
        offers: "S3, SQS, SNS, DynamoDB, Lambda, Secrets Manager and more",
        heavy: "Lambda, RDS, ECS",
        console: true,
    },
    Emulator {
        provider: "azure",
        label: "Azure",
        name: "Local Azure",
        service: "azure",
        image: "floci/floci-az",
        tag: "0.20.0",
        port: 4577,
        offers: "Blob, Queue, Table, Service Bus, Cosmos DB, Key Vault and more",
        heavy: "Functions",
        console: true,
    },
    Emulator {
        provider: "gcp",
        label: "Google Cloud",
        name: "Local Google Cloud",
        service: "gcp",
        image: "floci/floci-gcp",
        tag: "0.16.0",
        port: 4588,
        offers: "Cloud Storage, Pub/Sub, Firestore, Secret Manager and more",
        heavy: "Kafka, PostgreSQL, Kubernetes",
        console: false,
    },
    Emulator {
        provider: "oci",
        label: "Oracle Cloud",
        name: "Local Oracle Cloud",
        service: "oci",
        image: "floci/floci-oci",
        tag: "0.9.0",
        port: 4599,
        offers: "Object Storage, IAM, Kubernetes (OKE) and more",
        heavy: "Kubernetes",
        console: false,
    },
];

pub fn find(provider: &str) -> Option<&'static Emulator> {
    EMULATORS.iter().find(|e| e.provider == provider)
}

impl Emulator {
    pub fn image_ref(&self) -> String {
        format!("{}:{}", self.image, self.tag)
    }

    pub fn url(&self) -> String {
        format!("http://localhost:{}", self.port)
    }

    pub fn console_url(&self) -> String {
        format!("http://localhost:{}/_floci/ui", self.port)
    }

    pub fn health_url(&self) -> String {
        format!("http://localhost:{}/_floci/health", self.port)
    }

    /// True when a container image is of this emulator: "floci/floci:2.7.0", "docker.io/floci/floci".
    pub fn is_image(&self, image: &str) -> bool {
        let repo = image.rsplit_once(':').filter(|(_, tag)| !tag.contains('/')).map_or(image, |(r, _)| r);
        let repo = repo.trim_start_matches("docker.io/").trim_start_matches("index.docker.io/");
        repo == self.image
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn images_are_pinned_and_ports_differ() {
        let mut ports: Vec<u16> = EMULATORS.iter().map(|e| e.port).collect();
        ports.sort_unstable();
        ports.dedup();
        assert_eq!(ports, vec![4566, 4577, 4588, 4599]);
        for e in &EMULATORS {
            assert!(e.tag != "latest" && e.tag.split('.').count() == 3 && e.tag.split('.').all(|p| p.parse::<u32>().is_ok()), "{}", e.image);
        }
        assert_eq!(find("aws").unwrap().image_ref(), "floci/floci:2.7.0");
        assert_eq!(find("gcp").unwrap().console_url(), "http://localhost:4588/_floci/ui");
        assert!(find("nope").is_none());
    }

    #[test]
    fn recognises_its_images() {
        let aws = find("aws").unwrap();
        assert!(aws.is_image("floci/floci:2.7.0") && aws.is_image("floci/floci") && aws.is_image("docker.io/floci/floci:latest"));
        assert!(!aws.is_image("floci/floci-az:0.20.0") && !aws.is_image("postgres:16") && !aws.is_image("evil/floci/floci"));
        assert!(find("azure").unwrap().is_image("floci/floci-az:0.20.0"));
    }
}
