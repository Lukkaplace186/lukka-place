import ProjectCard from '@/components/projects/ProjectCard';
import HomeSectionHeader, { HOME_SECTION } from '@/components/HomeSectionHeader';
import { getRecentProjects } from '@/lib/developments';
import { memo } from '@/lib/memo';
import { getT } from '@/lib/i18n/server';
import { getFeatureFlags } from '@/lib/siteSettings';

/**
 * "Nouveaux projets" on the homepage: the most recently approved public
 * projects, at most six. Renders nothing when there is none — an empty
 * shelf would advertise an empty section. Read once a minute (lib/memo.js);
 * a failure hides the strip rather than the homepage.
 */
export default async function NewProjectsStrip() {
  // Hidden while Projets neufs is switched off on /admin/settings.
  if (!(await getFeatureFlags()).publicProjects) return null;
  const projects = await memo('projects:recent', 60_000, () => getRecentProjects(6)).catch(() => []);
  if (!projects.length) return null;
  const t = await getT();
  return (
    // The homepage's shared section header and rhythm (2026-11-04 landing pass).
    <section className={`bg-canvas ${HOME_SECTION}`}>
      <HomeSectionHeader title={t('projects.home.title')} href="/projets" linkLabel={t('projects.home.all')} />
      <div className="-mx-4 flex snap-x snap-mandatory scroll-px-4 gap-4 overflow-x-auto px-4 pb-2 sm:mx-0 sm:grid sm:grid-cols-2 sm:overflow-visible sm:px-0 lg:grid-cols-3">
        {projects.map((project) => (
          <div key={project.id} className="w-[85%] shrink-0 snap-start sm:w-auto">
            <ProjectCard project={project} />
          </div>
        ))}
      </div>
    </section>
  );
}
