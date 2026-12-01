import { Medium } from "@/shared/dtos";
import { ProjectStatus, ProjectType } from "@/shared/utils";

export type YPFProject = {
  id: string;
  publicId: string;
  title: string;
  abstract?: string;
  type: ProjectType;
  category?: string;
  location?: string;
  scheduledStart: Date;
  scheduledEnd: Date;
  status: ProjectStatus;
  featuredMediumUrl?: string;
  enrollmentCount: number;
  chapterName?: string;
  /** The committee that owns and runs the project. */
  committee?: { id: string; name: string };
  budget?: number;
  targetVolunteers?: number;
};

export type YPFProjectDetail = {
  id: string;
  publicId: string;
  title: string;
  type: ProjectType;
  category?: string;
  abstract?: string;
  description?: string;
  location?: string;
  objectives?: string[];
  impact?: string;
  scheduledStart: Date;
  scheduledEnd: Date;
  status: ProjectStatus;
  featuredMedia?: {
    caption?: string;
    medium: Medium;
  }[];
  enrollmentCount: number;
  budget?: number;
  targetVolunteers?: number;
  committee?: { id: string; name: string };
  chapter?: {
    id: string;
    name: string;
  };
};

export type YPFProjectMedium = {
  id: string;
  caption?: string;
  isFeatured: boolean;
  medium: Medium;
};
