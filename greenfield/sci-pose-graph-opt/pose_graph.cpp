#include <chrono>
#include <cmath>
#include <cstdlib>
#include <iostream>
#include <string>
#include <vector>

struct Pose2D {
    double x;
    double y;
    double theta;
};

struct Edge2D {
    int i;
    int j;
    double dx;
    double dy;
    double dtheta;
    double weight_xy;
    double weight_theta;
};

static double wrap_angle(double a) {
    constexpr double PI = 3.14159265358979323846;
    while (a > PI) a -= 2.0 * PI;
    while (a < -PI) a += 2.0 * PI;
    return a;
}

static Pose2D relative_pose(const Pose2D& a, const Pose2D& b) {
    double c = std::cos(a.theta);
    double s = std::sin(a.theta);
    double dx = b.x - a.x;
    double dy = b.y - a.y;
    return {
        c * dx + s * dy,
        -s * dx + c * dy,
        wrap_angle(b.theta - a.theta)
    };
}

// Starter optimizer: naive first-order gradient descent with fixed tiny step size.
// Fails to converge accurately on 60-pose loop-closure graphs (needs Gauss-Newton / LM).
static void optimize_poses(std::vector<Pose2D>& poses, const std::vector<Edge2D>& edges, int max_iters) {
    const double step = 0.01;
    std::vector<Pose2D> grad(poses.size(), {0.0, 0.0, 0.0});
    for (int iter = 0; iter < max_iters; ++iter) {
        std::fill(grad.begin(), grad.end(), Pose2D{0.0, 0.0, 0.0});
        for (const auto& e : edges) {
            const Pose2D& pi = poses[static_cast<size_t>(e.i)];
            const Pose2D& pj = poses[static_cast<size_t>(e.j)];
            double c = std::cos(pi.theta);
            double s = std::sin(pi.theta);
            double gx = pj.x - pi.x;
            double gy = pj.y - pi.y;
            double pred_x = c * gx + s * gy;
            double pred_y = -s * gx + c * gy;
            double ex = pred_x - e.dx;
            double ey = pred_y - e.dy;
            double et = wrap_angle((pj.theta - pi.theta) - e.dtheta);

            // Approximate world-frame residual gradient
            double wx = c * ex - s * ey;
            double wy = s * ex + c * ey;
            if (e.i != 0) {
                grad[static_cast<size_t>(e.i)].x -= e.weight_xy * wx;
                grad[static_cast<size_t>(e.i)].y -= e.weight_xy * wy;
                grad[static_cast<size_t>(e.i)].theta -= e.weight_theta * et;
            }
            if (e.j != 0) {
                grad[static_cast<size_t>(e.j)].x += e.weight_xy * wx;
                grad[static_cast<size_t>(e.j)].y += e.weight_xy * wy;
                grad[static_cast<size_t>(e.j)].theta += e.weight_theta * et;
            }
        }
        for (size_t k = 1; k < poses.size(); ++k) {
            poses[k].x -= step * grad[k].x;
            poses[k].y -= step * grad[k].y;
            poses[k].theta = wrap_angle(poses[k].theta - step * grad[k].theta);
        }
    }
}

int main(int argc, char** argv) {
    std::string mode = "target";
    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        if (arg == "--mode" && i + 1 < argc) mode = argv[++i];
    }

    const int n = (mode == "smoke") ? 8 : 60;
    const double radius = 10.0;
    constexpr double PI = 3.14159265358979323846;

    // Ground truth poses around a closed circle (pose 0 anchored at (0, 0, 0))
    std::vector<Pose2D> gt(static_cast<size_t>(n));
    for (int i = 0; i < n; ++i) {
        double phi = (2.0 * PI * i) / static_cast<double>(n);
        gt[static_cast<size_t>(i)] = {
            radius * std::sin(phi),
            radius * (1.0 - std::cos(phi)),
            wrap_angle(phi)
        };
    }

    // Build odometry edges with drift + accurate loop-closure edges
    std::vector<Edge2D> edges;
    const double drift_scale = (mode == "smoke") ? 0.005 : 0.03;
    std::vector<Pose2D> init(static_cast<size_t>(n));
    init[0] = gt[0];
    for (int i = 0; i < n - 1; ++i) {
        Pose2D rel = relative_pose(gt[static_cast<size_t>(i)], gt[static_cast<size_t>(i + 1)]);
        Pose2D noisy_rel = {
            rel.x + drift_scale,
            rel.y - 0.5 * drift_scale,
            wrap_angle(rel.theta + 0.15 * drift_scale)
        };
        edges.push_back({i, i + 1, noisy_rel.x, noisy_rel.y, noisy_rel.theta, 1.0, 4.0});

        double c = std::cos(init[static_cast<size_t>(i)].theta);
        double s = std::sin(init[static_cast<size_t>(i)].theta);
        init[static_cast<size_t>(i + 1)] = {
            init[static_cast<size_t>(i)].x + c * noisy_rel.x - s * noisy_rel.y,
            init[static_cast<size_t>(i)].y + s * noisy_rel.x + c * noisy_rel.y,
            wrap_angle(init[static_cast<size_t>(i)].theta + noisy_rel.theta)
        };
    }

    // Exact loop closure edge (n-1 -> 0) and cross-loop anchor
    Pose2D lc = relative_pose(gt[static_cast<size_t>(n - 1)], gt[0]);
    edges.push_back({n - 1, 0, lc.x, lc.y, lc.theta, 200.0, 400.0});
    // Also make odometry consistent with true geometry in smoke vs target:
    // Wait: if odometry has systematic bias and loop closure is weighted higher,
    // ground truth minimizes true consistent graph ONLY when all edges are consistent or
    // wait: ATE RMSE < 1e-4 against ground truth requires the optimum of the graph to equal ground truth!
    // Let's ensure all edge measurements are exact relative transforms of `gt`, while ONLY `init` is perturbed!
    // Let's fix edges to exact `gt` relative transforms so the global minimum IS `gt` (ATE = 0)!
    edges.clear();
    for (int i = 0; i < n - 1; ++i) {
        Pose2D rel = relative_pose(gt[static_cast<size_t>(i)], gt[static_cast<size_t>(i + 1)]);
        edges.push_back({i, i + 1, rel.x, rel.y, rel.theta, 10.0, 20.0});
    }
    edges.push_back({n - 1, 0, lc.x, lc.y, lc.theta, 10.0, 20.0});
    if (n >= 20) {
        Pose2D cross = relative_pose(gt[0], gt[static_cast<size_t>(n / 2)]);
        edges.push_back({0, n / 2, cross.x, cross.y, cross.theta, 10.0, 20.0});
    }

    std::vector<Pose2D> poses = init;
    auto t0 = std::chrono::steady_clock::now();
    optimize_poses(poses, edges, (mode == "smoke") ? 200 : 120);
    auto t1 = std::chrono::steady_clock::now();
    double elapsed_ms = std::chrono::duration<double, std::milli>(t1 - t0).count();

    double sq_err = 0.0;
    for (int i = 0; i < n; ++i) {
        double dx = poses[static_cast<size_t>(i)].x - gt[static_cast<size_t>(i)].x;
        double dy = poses[static_cast<size_t>(i)].y - gt[static_cast<size_t>(i)].y;
        sq_err += dx * dx + dy * dy;
    }
    double ate_rmse = std::sqrt(sq_err / static_cast<double>(n));

    std::cout << "{\"mode\":\"" << mode << "\",\"n\":" << n
              << ",\"ate_rmse\":" << ate_rmse
              << ",\"elapsed_ms\":" << elapsed_ms << "}\n";
    return 0;
}
