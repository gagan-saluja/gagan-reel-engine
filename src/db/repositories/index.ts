import type { SqliteDb } from "../connection.js";
import { AssetRepository } from "./asset-repo.js";
import { JobRepository } from "./job-repo.js";
import { ProjectRepository } from "./project-repo.js";
import { TimelineRepository } from "./timeline-repo.js";

export * from "./project-repo.js";
export * from "./asset-repo.js";
export * from "./timeline-repo.js";
export * from "./job-repo.js";

export interface EngineRepositories {
  projects: ProjectRepository;
  assets: AssetRepository;
  timelines: TimelineRepository;
  jobs: JobRepository;
}

export function createEngineRepositories(db: SqliteDb): EngineRepositories {
  return {
    projects: new ProjectRepository(db),
    assets: new AssetRepository(db),
    timelines: new TimelineRepository(db),
    jobs: new JobRepository(db),
  };
}
